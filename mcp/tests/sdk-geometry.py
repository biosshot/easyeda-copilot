"""Optional geometry example tests; run with Shapely installed."""
import json
import math
import sys
sys.dont_write_bytecode = True
import unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'docs/execution/examples/shapely'))
from eda_geometry import path_points,source_geometry,pad_geometry
from copper_check import load_snapshot,connectivity,clearance,same_net_seams,check
from shapely.geometry import box,mapping
from shapely.geometry import Polygon,Point
from easyeda_copilot.units import convert_length,mil_to_mm,mm_to_mil,assert_unit_scale

class GeometryTests(unittest.TestCase):
    def test_units(self):
        self.assertAlmostEqual(mil_to_mm(100),2.54)
        self.assertAlmostEqual(mm_to_mil(2.54),100)
        self.assertAlmostEqual(convert_length(10,.254),2.54)
        assert_unit_scale(10,2.54,.254,.001)
        for args in [(10,2.54,.0254,.001),(0,0,.254,.001),(10,2.54,.254,2)]:
            with self.assertRaises(ValueError):assert_unit_scale(*args)
        for args in [(True,1),(math.nan,1),(1,0),(1,-1),(1,1,0)]:
            with self.assertRaises(ValueError):convert_length(*args)

    def test_holes_and_nested_islands(self):
        src=[['R',0,10,10,10,0,0],['R',2,8,6,6,0,0],['R',4,6,2,2,0,0]]
        g=source_geometry(src,mm_per_unit=1)
        self.assertAlmostEqual(g.area,68)
        self.assertFalse(g.covers(Point(3,3)))
        self.assertTrue(g.covers(Point(5,5)))
        self.assertAlmostEqual(source_geometry(src,mm_per_unit=.1).area,.68)

    def test_signed_arc_and_angle_not_scaled(self):
        src=[1,0,'ARC',180,-1,0,'L',1,0]
        g=source_geometry(src,mm_per_unit=1,max_error_mm=.0001)
        self.assertAlmostEqual(g.area,math.pi/2,delta=.001)
        self.assertGreater(g.centroid.y,0)
        reverse=source_geometry([1,0,'ARC',-180,-1,0,'L',1,0],mm_per_unit=1,max_error_mm=.0001)
        self.assertLess(reverse.centroid.y,0)
        scaled=source_geometry(src,mm_per_unit=10,max_error_mm=.001)
        self.assertAlmostEqual(scaled.area,g.area*100,delta=.001)

    def test_circle_stroke_and_cubic(self):
        g=source_geometry(['CIRCLE',0,0,2],mm_per_unit=1,max_error_mm=.001)
        self.assertAlmostEqual(g.area,4*math.pi,delta=.02)
        stroke=source_geometry([0,0,'L',10,0],mm_per_unit=.1,filled=False,line_width=2,max_error_mm=.0001)
        self.assertAlmostEqual(stroke.area,.2+math.pi*.01,delta=.001)
        points=path_points([0,0,'C',0,1,1,1,1,0],mm_per_unit=1,max_error_mm=.001)
        self.assertEqual(points[0],(0,0));self.assertEqual(points[-1],(1,0))
        self.assertAlmostEqual(max(y for x,y in points),.75)

    def test_pads_pose_and_shapes(self):
        g=pad_geometry(['RECT',2,4,0],10,20,90,mm_per_unit=1)
        self.assertEqual(g.bounds,(8,19,12,21))
        self.assertAlmostEqual(pad_geometry(['ELLIPSE',2,2],0,0,0,mm_per_unit=1,max_error_mm=.0001).area,math.pi,delta=.002)
        self.assertAlmostEqual(pad_geometry(['OVAL',4,2],0,0,0,mm_per_unit=1,max_error_mm=.0001).area,4+math.pi,delta=.002)

    def test_unsupported_and_invalid_are_explicit(self):
        for src in [[0,0,'BOGUS',1,2],['R',0,0,2,2,45,0],[0,0,'L',1],['CIRCLE',0,0,-1],[0,0,'ARC',360,0,0]]:
            with self.assertRaises(ValueError):source_geometry(src,mm_per_unit=1)
        bowtie=[0,0,'L',2,2,0,2,2,0,0,0]
        with self.assertRaises(ValueError):source_geometry(bowtie,mm_per_unit=1)
        with self.assertWarns(RuntimeWarning):
            g=source_geometry(bowtie,mm_per_unit=1,repair_invalid=True)
        self.assertTrue(g.is_valid)
        diagnostics=[]
        with self.assertWarns(RuntimeWarning):
            spur=source_geometry([0,0,'L',2,0,2,2,1,2,1,3,1,2,0,2,0,0],mm_per_unit=1,repair_invalid=True,diagnostics=diagnostics)
        self.assertAlmostEqual(spur.area,4)
        self.assertIn('LineString',diagnostics[0]['discarded_non_area_types'])
        with self.assertRaises(ValueError):source_geometry(['R',0,0,1,1,0,0],mm_per_unit=1,fill_rule='nonzero')

    def test_pour_stroke_grows_filled_rings_to_the_copper_edge(self):
        ring=['R',0,10,10,10,0,0]
        bare=source_geometry(ring,mm_per_unit=1)
        grown=source_geometry(ring,mm_per_unit=1,stroke_mm=.2032,max_error_mm=.0001)
        self.assertAlmostEqual(grown.bounds[0],-.1016,places=6)
        self.assertAlmostEqual(grown.bounds[2],10.1016,places=6)
        # Round joins: the corner is a quarter circle, not a square.
        self.assertAlmostEqual(grown.area,100+4*10*.1016+math.pi*.1016**2,delta=.001)
        self.assertFalse(grown.covers(Point(-.1,-.1)))
        self.assertTrue(bare.distance(Point(-.1016,5))>.1 and grown.distance(Point(-.1016,5))<1e-6)
        # A hole shrinks by the same half stroke.
        holed=source_geometry([['R',0,10,10,10,0,0],['R',4,6,2,2,0,0]],mm_per_unit=1,stroke_mm=.2,max_error_mm=.0001)
        self.assertTrue(holed.covers(Point(4.05,5)))
        self.assertFalse(holed.covers(Point(5,5)))
        # Stroked spokes keep their own width; zero or no stroke changes nothing.
        spoke=source_geometry([0,0,'L',10,0],mm_per_unit=.1,filled=False,line_width=2,stroke_mm=.2)
        self.assertAlmostEqual(spoke.area,source_geometry([0,0,'L',10,0],mm_per_unit=.1,filled=False,line_width=2).area)
        self.assertAlmostEqual(source_geometry(ring,mm_per_unit=1,stroke_mm=0).area,100)
        with self.assertRaises(ValueError):source_geometry(ring,mm_per_unit=1,stroke_mm=-1)

def square_fill(fid,x0,size=2,net='NET_A',layer=1):
    return {'id':fid,'net':net,'layer':layer,'geometry':mapping(box(x0,0,x0+size,size))}

def rect_pad(pid,net,x,y,w=.5,h=.5,layers=(1,)):
    return {'id':pid,'net':net,'layers':list(layers),'x':x,'y':y,'geometry':mapping(box(x-w/2,y-h/2,x+w/2,y+h/2))}

class CopperCheckTests(unittest.TestCase):
    def test_abutting_fills_keep_a_seam_until_a_track_joins_them(self):
        snap={'fills':[square_fill('fa',0),square_fill('fb',2.033)]}
        items=load_snapshot(snap)
        seams=same_net_seams(items)
        self.assertEqual(len(seams),1)
        self.assertAlmostEqual(seams[0]['gap'],.033,places=4)
        self.assertAlmostEqual(seams[0]['at'][0],2.0165,places=4)
        self.assertEqual(len(connectivity(items)['NET_A']),2)
        snap['tracks']=[{'id':'t1','net':'NET_A','layer':1,'width':.15,'points':[[1.5,1],[2.5,1]]}]
        self.assertEqual(len(connectivity(load_snapshot(snap))['NET_A']),1)
        # Another net, another layer, or a wide gap is no seam.
        self.assertEqual(same_net_seams(load_snapshot({'fills':[square_fill('fa',0),square_fill('fb',2.033,layer=2)]})),[])
        self.assertEqual(same_net_seams(load_snapshot({'fills':[square_fill('fa',0),square_fill('fb',2.033,net='NET_B')]})),[])
        self.assertEqual(same_net_seams(load_snapshot({'fills':[square_fill('fa',0),square_fill('fb',2.2)]})),[])

    def test_islands_follow_layers_and_vias(self):
        snap={'pads':[rect_pad('U1.1','NET_A',0,0),rect_pad('U1.2','NET_A',3,0,layers=(2,))],
              'tracks':[{'id':'t1','net':'NET_A','layer':1,'width':.2,'points':[[0,0],[3,0]]}]}
        self.assertEqual(len(connectivity(load_snapshot(snap))['NET_A']),2,'top track does not reach a bottom pad')
        snap['vias']=[{'id':'v1','net':'NET_A','x':3,'y':0,'diameter':.4,'drill':.2}]
        islands=connectivity(load_snapshot(snap))['NET_A']
        self.assertEqual(len(islands),1)
        self.assertEqual(sorted(islands[0]['pads']),['U1.1','U1.2'])
        multi=load_snapshot({'fills':[{'id':'f','net':'GND','layer':1,'geometry':mapping(box(0,0,1,1).union(box(3,0,4,1)))}]})
        self.assertEqual([item.id for item in multi],['f#0','f#1'])

    def test_class_clearance_and_region_override(self):
        snap={'pads':[rect_pad('R1.1','NET_B',0,0,w=.5,h=.5)],
              'tracks':[{'id':'t1','net':'SIG_P','layer':1,'width':.1,'points':[[.42,-1],[.42,1]]}]}
        items=load_snapshot(snap)
        rules={'clearance':.1,'classes':[{'nets':['SIG_P','SIG_N'],'clearance':.15}]}
        rows=clearance(items,rules)
        self.assertEqual([row['kind'] for row in rows],['copper'])
        self.assertAlmostEqual(rows[0]['distance'],.12,places=4)
        self.assertEqual(rows[0]['need'],.15)
        self.assertEqual(clearance(items,{'clearance':.1}),[],'default rule alone is met')
        region={**rules,'regions':[{'polygon':[[-1,-1],[1,-1],[1,1],[-1,1]],'clearance':.09}]}
        self.assertEqual(clearance(items,region),[])
        elsewhere={**rules,'regions':[{'polygon':[[5,5],[6,5],[6,6],[5,6]],'clearance':.09}]}
        self.assertEqual(len(clearance(items,elsewhere)),1)
        other_layer={**rules,'regions':[{'polygon':[[-1,-1],[1,-1],[1,1],[-1,1]],'clearance':.09,'layers':[2]}]}
        self.assertEqual(len(clearance(items,other_layer)),1)
        same_net={'pads':[rect_pad('R1.1','SIG_P',0,0)],'tracks':snap['tracks']}
        self.assertEqual(clearance(load_snapshot(same_net),rules),[])

    def test_hole_to_copper_hole_to_hole_and_edge(self):
        snap={'vias':[{'id':'v1','net':'NET_A','x':0,'y':0,'diameter':.4,'drill':.2}],
              'tracks':[{'id':'t1','net':'NET_B','layer':1,'width':.1,'points':[[.34,-1],[.34,1]]}]}
        rows=clearance(load_snapshot(snap),{'clearance':.08,'hole_to_copper':.2})
        self.assertEqual([row['kind'] for row in rows],['hole_to_copper'])
        self.assertAlmostEqual(rows[0]['distance'],.19,places=3)
        self.assertEqual(rows[0]['a']['id'],'v1')
        two={'vias':[{'id':'v1','net':'NET_A','x':0,'y':0,'diameter':.4,'drill':.2},{'id':'v2','net':'NET_A','x':.5,'y':0,'diameter':.4,'drill':.2}]}
        self.assertEqual([row['kind'] for row in clearance(load_snapshot(two),{'clearance':.1,'hole_to_hole':.35})],['hole_to_hole'])
        edged={'tracks':[{'id':'t1','net':'NET_A','layer':1,'width':.2,'points':[[.2,1],[.2,4]]}],'outline':[[0,0],[10,0],[10,10],[0,10]]}
        report=check(edged,{'clearance':.1,'edge':.3})
        self.assertEqual([row['kind'] for row in report['clearance']],['edge'])
        self.assertAlmostEqual(report['clearance'][0]['distance'],.1,places=4)

    def test_check_reports_split_nets_only(self):
        report=check({'fills':[square_fill('fa',0),square_fill('fb',2.033)]},{'clearance':.1})
        self.assertEqual(list(report['split_nets']),['NET_A'])
        self.assertEqual(len(report['seams']),1)
        self.assertEqual(check({'fills':[square_fill('fa',0)]},{'clearance':.1})['split_nets'],{})

class _Remote:
    """Fake SDK proxy: every getState_X() is awaitable."""
    def __init__(self,**state):self._state=state
    def __getattr__(self,name):
        if not name.startswith('getState_'):raise AttributeError(name)
        async def get():return self._state[name[9:]]
        return get

class _Api:
    def __init__(self,items,pins=None):self._items=items;self._pins=pins or {}
    async def getAll(self):return self._items
    async def getAllPinsByPrimitiveId(self,pid):return self._pins.get(pid,[])

class _Path:
    def __init__(self,src):self._src=src
    async def getSource(self):return self._src

class InspectSnapshotTests(unittest.TestCase):
    def test_snapshot_converts_units_and_keeps_pour_net_and_layer(self):
        import asyncio,argparse
        from inspect_copper import collect_fills,snapshot
        eda=argparse.Namespace(
            pcb_PrimitivePour=_Api([_Remote(PrimitiveId='p1',Net='GND',Layer=2)]),
            pcb_PrimitivePoured=_Api([_Remote(PourPrimitiveId='p1',PourFills=[{'fill':True,'lineWidth':0,'path':_Path(['R',0,10,10,10,0,0])}]),
                                      _Remote(PourPrimitiveId='p9',PourFills=[{'fill':True,'lineWidth':0,'path':_Path(['R',0,10,10,10,0,0])}])]),
            pcb_PrimitiveLine=_Api([_Remote(PrimitiveId='t1',Net='NET_A',Layer=1,StartX=0,StartY=0,EndX=100,EndY=0,LineWidth=10),
                                    _Remote(PrimitiveId='s1',Net='',Layer=3,StartX=0,StartY=5,EndX=100,EndY=5,LineWidth=6),
                                    _Remote(PrimitiveId='o1',Net='',Layer=11,StartX=0,StartY=-5,EndX=100,EndY=-5,LineWidth=10),
                                    _Remote(PrimitiveId='t2',Net='NET_B',Layer=15,StartX=0,StartY=50,EndX=100,EndY=50,LineWidth=10)]),
            pcb_PrimitiveVia=_Api([_Remote(PrimitiveId='v1',Net='NET_A',X=100,Y=0,Diameter=24,HoleDiameter=12)]),
            pcb_PrimitiveComponent=_Api([_Remote(PrimitiveId='c1',Designator='U1')],{'c1':[
                _Remote(PadNumber='1',Net='NET_A',Layer=1,X=0,Y=0,Rotation=0,Pad=['RECT',20,20,0]),
                _Remote(PadNumber='2',Net='NET_B',Layer=12,X=50,Y=0,Rotation=0,Pad=['POLYGON'])]}))
        args=argparse.Namespace(out='x.json',poured_mm_per_unit=.254,pour_stroke_mm=.2032,error_mm=.005,repair_invalid=False,primitive_mm_per_unit=.0254)
        async def run():
            skipped={};printed=[]
            fills=await collect_fills(eda,args,skipped,report=printed.append)
            self.assertEqual(len(printed),2)
            return await snapshot(eda,args,fills,skipped)
        snap=asyncio.run(run())
        self.assertEqual([fill['id'] for fill in snap['fills']],['p1'])
        self.assertEqual((snap['fills'][0]['net'],snap['fills'][0]['layer']),('GND',2))
        self.assertEqual([track['id'] for track in snap['tracks']],['t1','t2'],'silkscreen and outline lines are not copper')
        self.assertAlmostEqual(snap['tracks'][0]['width'],.254)
        self.assertAlmostEqual(snap['tracks'][0]['points'][1][0],2.54)
        self.assertAlmostEqual(snap['vias'][0]['drill'],.3048)
        self.assertEqual([pad['id'] for pad in snap['pads']],['U1.1'])
        self.assertEqual(snap['skipped'],{'fill without pour':1,'pad shape':1,'non-copper line':2})
        items=load_snapshot(json.loads(json.dumps(snap)))
        self.assertEqual(len(connectivity(items)['NET_A']),1)
        fill=[item for item in items if item.kind=='fill'][0]
        self.assertAlmostEqual(fill.geom.bounds[0],-.1016,places=4)

    def test_geometry_dump_becomes_a_copper_check_snapshot(self):
        from geometry_dump import to_snapshot
        square=lambda x0,y0,x1,y1:[[x0,y0,'L',x1,y0,x1,y1,x0,y1]]
        dump={'format':'pcb-geometry/1','units':'mm','fill_ring_is_stroke_centerline':True,
              'outline':[{'id':'o1','sources':square(0,0,20,10)}],
              'polylines':[{'id':'s1','net':'','layer':3,'width':.15,'sources':[[0,0,'L',5,0]]},
                           {'id':'k1','net':'NET_A','layer':1,'width':.2,'sources':[[7,3,'L',9,3,9,5]]}],
              'tracks':[{'id':'t1','net':'NET_A','layer':1,'width':.2,'points':[[1,1],[5,1]]}],
              'arcs':[{'id':'a1','net':'NET_A','layer':1,'width':.2,'start':[5,1],'end':[7,3],'angle':90},
                      {'id':'a2','net':'','layer':3,'width':.1,'start':[0,0],'end':[1,1],'angle':90}],
              'vias':[{'id':'v1','net':'NET_A','x':7,'y':3,'diameter':.6,'drill':.3}],
              'components':[{'id':'c1','designator':'U1','pads':[
                  {'id':'p1','number':'1','net':'NET_A','layer':1,'x':1,'y':1,'rotation':0,'shape':['RECT',.5,.5,0]},
                  {'id':'p2','number':'2','net':'GND','layer':12,'x':3,'y':5,'rotation':90,'shape':['OVAL',.6,1.2],'hole':{'kind':'ROUND','width':.4},'hole_diameter':.4},
                  {'id':'p3','number':'3','net':'GND','layer':1,'x':4,'y':5,'rotation':0,'shape':None,'shape_native':['NGON',20,6]}]}],
              'pads':[{'id':'f1','number':'1','net':'GND','layer':12,'x':15,'y':5,'rotation':0,'shape':['ELLIPSE',1,1],'hole':{'kind':'SLOT','width':.3,'height':.6}}],
              'fills':[{'pour_id':'g1','net':'GND','layer':2,'fill':True,'line_width':0,'sources':square(2,2,18,8)},
                       {'pour_id':'g1','net':'GND','layer':2,'fill':False,'line_width':.254,'sources':[[18,5,'L',19,5]]}],
              'explicit_fills':[{'id':'e1','net':'GND','layer':1,'sources':square(10,6,12,8)}]}
        snap=to_snapshot(dump,pour_stroke_mm=.2032)
        self.assertEqual([p['id'] for p in snap['pads']],['U1.1','U1.2','pad:f1'])
        self.assertEqual(snap['pads'][0]['layers'],[1]);self.assertIsNone(snap['pads'][1]['layers'])
        self.assertEqual(snap['pads'][1]['hole_diameter'],.4)
        self.assertEqual(snap['skipped'],{'pad shape':1,'non-round pad hole':1})
        self.assertEqual([t['id'] for t in snap['tracks']],['t1','a1','k1'],'non-copper arcs and polylines are left out; copper polylines are tracks')
        self.assertEqual(snap['tracks'][2]['points'],[[7,3],[9,3],[9,5]])
        self.assertEqual(snap['tracks'][1]['points'][-1],[7,3])
        self.assertEqual([f['id'] for f in snap['fills']],['g1','e1'])
        items=load_snapshot(json.loads(json.dumps(snap)))
        fill=[item for item in items if item.id.startswith('g1')]
        self.assertAlmostEqual(min(item.geom.bounds[0] for item in fill),2-.1016,places=4)
        self.assertEqual(len(connectivity(items)['NET_A']),1,'track, arc, via and pad join')
        self.assertEqual(snap['outline'][0],[0,0])
        with self.assertRaises(ValueError):to_snapshot({'format':'other'})
        self.assertNotIn('dump_warnings',snap)
        failed=to_snapshot({**dump,'warnings':['pcb_PrimitiveLine.getAll() failed (busy): tracks and lines are empty']},pour_stroke_mm=.2032)
        self.assertEqual(failed['dump_warnings'],['pcb_PrimitiveLine.getAll() failed (busy): tracks and lines are empty'])
        report=check(json.loads(json.dumps(failed)),{'clearance':.1})
        self.assertEqual(report['dump_warnings'],failed['dump_warnings'],'copper_check passes the dump warnings on')
        self.assertNotIn('dump_warnings',check(json.loads(json.dumps(snap)),{'clearance':.1}))

if __name__=='__main__':unittest.main()
