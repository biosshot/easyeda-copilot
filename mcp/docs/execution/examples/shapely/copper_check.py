"""Optional Shapely 2.x example: offline copper checks on a snapshot in millimetres.

    python copper_check.py snapshot.json rules.json

Read-only and editor-free. A snapshot comes from `inspect_copper.py --out` or
from your own export; rules come from the board's DRC. The results are a
filter for review, not a DRC result: native DRC remains the final check.

Snapshot (all lengths in mm, coordinates in the native XY axes):

    {"pads":   [{"id": "U1.1", "net": "NET_A", "layers": [1], "geometry": GeoJSON,
                 "x": 0, "y": 0, "hole_diameter": 0.3}],          # layers null = every layer
     "tracks": [{"id": "a1", "net": "NET_A", "layer": 1, "width": 0.15,
                 "points": [[0, 0], [1, 0]]}],
     "vias":   [{"id": "b2", "net": "NET_A", "x": 0, "y": 0, "diameter": 0.4,
                 "drill": 0.2}],                                   # optional "layers"
     "fills":  [{"id": "c3", "net": "GND", "layer": 2, "geometry": GeoJSON}],
     "outline": [[x, y], ...]}                                    # optional

Fill geometry must already be the real copper edge (grown by the pour stroke,
see eda_geometry.source_geometry(stroke_mm=...)).

Rules:

    {"clearance": 0.15,                                   # default copper to copper
     "classes": [{"nets": ["SIG_P", "SIG_N"], "clearance": 0.2}],
     "regions": [{"polygon": [[x, y], ...], "clearance": 0.09, "layers": [1]}],
     "fill_clearance": 0.25, "hole_to_copper": 0.2, "hole_to_hole": 0.25, "edge": 0.3}
"""
import collections
import json
import math
import sys
from dataclasses import dataclass
from typing import Optional

from shapely import STRtree
from shapely.geometry import LineString, Point, Polygon, shape
from shapely.ops import nearest_points

EPSILON_MM = 1e-6


@dataclass(frozen=True)
class Item:
    kind: str                 # pad, track, via, fill
    id: str
    net: str
    layers: Optional[frozenset]  # None: every copper layer
    geom: object
    hole: Optional[object] = None


def _number(value, name):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValueError(f'{name} must be a finite number')
    return float(value)


def _layers(value):
    if value is None:
        return None
    return frozenset(int(layer) for layer in value)


def _pieces(geom):
    return [g for g in getattr(geom, 'geoms', [geom]) if not g.is_empty and g.area > 0]


def load_snapshot(data):
    """Snapshot dict -> list of Item. Multi-part fills become one item per piece (id#k)."""
    items = []
    for pad in data.get('pads', []):
        hole = None
        if pad.get('hole_diameter'):
            hole = Point(_number(pad['x'], 'pad x'), _number(pad['y'], 'pad y')).buffer(_number(pad['hole_diameter'], 'hole') / 2, quad_segs=16)
        items.append(Item('pad', str(pad['id']), pad.get('net') or '', _layers(pad.get('layers')), shape(pad['geometry']), hole))
    for track in data.get('tracks', []):
        points = [tuple(p) for p in track['points']]
        if len(points) < 2:
            raise ValueError(f"track {track['id']} needs two points")
        width = _number(track['width'], 'track width')
        items.append(Item('track', str(track['id']), track.get('net') or '', frozenset([int(track['layer'])]),
                          LineString(points).buffer(width / 2, quad_segs=8)))
    for via in data.get('vias', []):
        at = Point(_number(via['x'], 'via x'), _number(via['y'], 'via y'))
        items.append(Item('via', str(via['id']), via.get('net') or '', _layers(via.get('layers')),
                          at.buffer(_number(via['diameter'], 'via diameter') / 2, quad_segs=16),
                          at.buffer(_number(via['drill'], 'via drill') / 2, quad_segs=16)))
    for fill in data.get('fills', []):
        parts = _pieces(shape(fill['geometry']))
        for index, part in enumerate(parts):
            item_id = str(fill['id']) if len(parts) == 1 else f"{fill['id']}#{index}"
            items.append(Item('fill', item_id, fill.get('net') or '', frozenset([int(fill['layer'])]), part))
    return items


def _shared_layers(a, b):
    if a.layers is None:
        return b.layers if b.layers is not None else None
    if b.layers is None:
        return a.layers
    return a.layers & b.layers


def _touches_layer(a, b):
    shared = _shared_layers(a, b)
    return shared is None or bool(shared)


def _point(geom):
    return [round(geom.x, 4), round(geom.y, 4)]


def connectivity(items, tol=0.002):
    """Islands per net: same-net items on a shared layer closer than tol are joined.

    Returns {net: [{"items": [...], "pads": [...]}, ...]}, largest island first.
    Items with no net are ignored. Keep tol far below any seam you want to find.
    """
    items = [item for item in items if item.net]
    parent = list(range(len(items)))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    tree = STRtree([item.geom for item in items])
    for i, a in enumerate(items):
        for j in tree.query(a.geom.buffer(tol)):
            j = int(j)
            if j <= i:
                continue
            b = items[j]
            if a.net != b.net or not _touches_layer(a, b):
                continue
            if a.geom.distance(b.geom) < tol:
                parent[find(i)] = find(j)
    groups = collections.defaultdict(lambda: collections.defaultdict(list))
    for i, item in enumerate(items):
        groups[item.net][find(i)].append(item)
    result = {}
    for net, islands in groups.items():
        rows = [{'items': [item.id for item in island], 'pads': [item.id for item in island if item.kind == 'pad']}
                for island in islands.values()]
        result[net] = sorted(rows, key=lambda row: -len(row['items']))
    return result


class _Rules:
    def __init__(self, rules):
        self.default = _number(rules.get('clearance', 0), 'clearance')
        self.net_clearance = {}
        for row in rules.get('classes', []):
            value = _number(row['clearance'], 'class clearance')
            for net in row['nets']:
                self.net_clearance[net] = max(self.net_clearance.get(net, 0), value)
        self.regions = [(Polygon(row['polygon']), _number(row['clearance'], 'region clearance'), _layers(row.get('layers')))
                        for row in rules.get('regions', [])]
        self.fill = rules.get('fill_clearance')
        self.hole_to_copper = rules.get('hole_to_copper')
        self.hole_to_hole = rules.get('hole_to_hole')
        self.edge = rules.get('edge')

    def net(self, net):
        return self.net_clearance.get(net, self.default)

    def copper(self, a, b, gap_mid, layers):
        """Required gap: class maximum, fill rule if a fill is involved, region override at the gap."""
        need = max(self.net(a.net), self.net(b.net))
        if self.fill is not None and 'fill' in (a.kind, b.kind):
            need = max(need, _number(self.fill, 'fill_clearance'))
        for polygon, value, region_layers in self.regions:
            if region_layers is not None and layers is not None and not (region_layers & layers):
                continue
            if polygon.covers(gap_mid):
                return value, True
        return need, False

    def largest(self):
        values = [self.default, *self.net_clearance.values(), *(value for _, value, _ in self.regions)]
        values += [_number(v, 'rule') for v in (self.fill, self.hole_to_copper, self.hole_to_hole) if v is not None]
        return max(values)


def _row(kind, distance, need, a, b, at, layers=None, **extra):
    row = {'kind': kind, 'distance': round(distance, 4), 'need': need,
           'a': {'kind': a.kind, 'id': a.id, 'net': a.net}, 'b': {'kind': b.kind, 'id': b.id, 'net': b.net},
           'at': at}
    if layers is not None:
        row['layers'] = sorted(layers)
    row.update(extra)
    return row


def clearance(items, rules, outline=None):
    """Rows for gaps below the rules, closest first.

    copper: different-net copper on a shared layer. The need is the larger
    class clearance of the two nets (and fill_clearance when a fill is
    involved); a region whose polygon covers the midpoint of the gap replaces
    it, so a tighter region rule can clear a row.
    hole_to_copper: a pad or via hole to copper of another net.
    hole_to_hole: any two holes. edge: copper to the outline, when given.
    """
    rules = rules if isinstance(rules, _Rules) else _Rules(rules)
    tree = STRtree([item.geom for item in items])
    reach = rules.largest() + EPSILON_MM
    rows = []
    for i, a in enumerate(items):
        for j in tree.query(a.geom.buffer(reach)):
            j = int(j)
            if j <= i:
                continue
            b = items[j]
            different = not (a.net and a.net == b.net)
            layers = _shared_layers(a, b)
            if different and (layers is None or layers):
                distance = a.geom.distance(b.geom)
                pa, pb = nearest_points(a.geom, b.geom)
                mid = Point((pa.x + pb.x) / 2, (pa.y + pb.y) / 2)
                need, region = rules.copper(a, b, mid, layers)
                if distance < need - EPSILON_MM:
                    rows.append(_row('copper', distance, need, a, b, _point(mid), layers, **({'region': True} if region else {})))
            if rules.hole_to_hole is not None and a.hole is not None and b.hole is not None:
                distance = a.hole.distance(b.hole)
                if distance < rules.hole_to_hole - EPSILON_MM:
                    rows.append(_row('hole_to_hole', distance, rules.hole_to_hole, a, b, _point(a.hole.centroid)))
            if rules.hole_to_copper is not None and different:
                for holder, other in ((a, b), (b, a)):
                    if holder.hole is None or other.kind not in ('track', 'fill'):
                        continue
                    distance = holder.hole.distance(other.geom)
                    if distance < rules.hole_to_copper - EPSILON_MM:
                        rows.append(_row('hole_to_copper', distance, rules.hole_to_copper, holder, other, _point(holder.hole.centroid)))
    if outline is not None and rules.edge is not None:
        edge = Polygon(outline).exterior
        for item in items:
            distance = edge.distance(item.geom)
            if distance < rules.edge - EPSILON_MM:
                at, _ = nearest_points(item.geom, edge)
                rows.append({'kind': 'edge', 'distance': round(distance, 4), 'need': rules.edge,
                             'a': {'kind': item.kind, 'id': item.id, 'net': item.net}, 'at': _point(at)})
    return sorted(rows, key=lambda row: (row['distance'] - row['need'], row['kind']))


def same_net_seams(items, max_gap=0.05, tol=0.002):
    """Same-net fill pieces on one layer that come within max_gap without touching.

    Native DRC does not report such a hairline gap, but the copper is not
    joined there. Returns rows with the gap and its midpoint.
    """
    fills = [item for item in items if item.kind == 'fill' and item.net]
    tree = STRtree([item.geom for item in fills])
    rows = []
    for i, a in enumerate(fills):
        for j in tree.query(a.geom.buffer(max_gap)):
            j = int(j)
            if j <= i:
                continue
            b = fills[j]
            if a.net != b.net or not (a.layers & b.layers):
                continue
            gap = a.geom.distance(b.geom)
            if tol <= gap <= max_gap + EPSILON_MM:
                pa, pb = nearest_points(a.geom, b.geom)
                rows.append({'net': a.net, 'layer': sorted(a.layers & b.layers)[0], 'gap': round(gap, 4),
                             'a': a.id, 'b': b.id, 'at': [round((pa.x + pb.x) / 2, 4), round((pa.y + pb.y) / 2, 4)]})
    return sorted(rows, key=lambda row: row['gap'])


def check(snapshot, rules, max_seam_gap=0.05, tol=0.002):
    """All three checks; nets with more than one island are listed.

    A snapshot's `dump_warnings` (geometry_dump.py: a native read failed and left a
    section empty) are passed on: an empty or clean result may then be incomplete.
    """
    items = load_snapshot(snapshot)
    islands = connectivity(items, tol=tol)
    result = {
        'split_nets': {net: rows for net, rows in islands.items() if len(rows) > 1},
        'clearance': clearance(items, rules, snapshot.get('outline')),
        'seams': same_net_seams(items, max_gap=max_seam_gap, tol=tol),
    }
    if snapshot.get('dump_warnings'):
        result['dump_warnings'] = list(snapshot['dump_warnings'])
    return result


if __name__ == '__main__':
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    with open(sys.argv[1]) as snapshot_file, open(sys.argv[2]) as rules_file:
        report = check(json.load(snapshot_file), json.load(rules_file))
    for text in report.get('dump_warnings', []):
        print(f'dump warning (the result may be incomplete): {text}', file=sys.stderr)
    print(json.dumps(report, indent=1))
