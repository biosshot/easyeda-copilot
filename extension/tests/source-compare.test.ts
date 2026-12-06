import assert from 'node:assert/strict';
import test from 'node:test';
import { compareDocumentSources } from '../src/eda/source-compare';

const head = (client: string, updateTime: number) =>
    `{"type":"DOCHEAD"}||{"docType":"PCB","uuid":"pcb-1","client":"${client}","version":"${updateTime}","updateTime":${updateTime},"editVersion":"3.2.149"}`;
const line = (id: string, ticket: number, endX: number, net = 'NET_A') =>
    `{"type":"LINE","id":"${id}","ticket":${ticket}}||{"netName":"${net}","layerId":1,"startX":0,"startY":0,"endX":${endX},"endY":0,"width":10,"locked":false}`;
const via = (id: string, ticket: number, x: number) =>
    `{"type":"VIA","id":"${id}","ticket":${ticket}}||{"netName":"NET_A","x":${x},"y":0,"holeDiameter":12,"diameter":24}`;
const source = (...records: string[]) => records.map((record, index) => index < records.length - 1 ? `${record}|` : record).join('\n');

test('identical records match regardless of order, tickets and regenerated header fields', () => {
    const saved = source(head('a', 1), line('t1', 10, 100), line('t2', 11, 200), via('v1', 12, 50));
    const readback = source(head('b', 2), via('v1', 40, 50), line('t2', 41, 200), line('t1', 42, 100));
    assert.deepEqual(compareDocumentSources(saved, readback), { equal: true });
});

test('changed, missing and extra records are counted by type', () => {
    const saved = source(head('a', 1), line('t1', 10, 100), line('t2', 11, 200), via('v1', 12, 50));
    const readback = source(head('a', 1), line('t1', 10, 150), line('t3', 13, 300), line('t4', 14, 400));
    assert.deepEqual(compareDocumentSources(saved, readback), {
        equal: false,
        difference: {
            missing: { LINE: 1, VIA: 1 },
            unexpected: { LINE: 2 },
            changed: { LINE: 1 },
            total: 5,
        },
    });
});

test('design fields of the header are still compared', () => {
    const saved = source(head('a', 1), line('t1', 10, 100));
    const readback = saved.replace('"docType":"PCB"', '"docType":"SCH_PAGE"');
    assert.deepEqual(compareDocumentSources(saved, readback).difference?.changed, { DOCHEAD: 1 });
});

test('a record with the same identity but a different net is a change', () => {
    const saved = source(head('a', 1), line('t1', 10, 100, 'NET_A'));
    const readback = source(head('a', 1), line('t1', 10, 100, 'NET_B'));
    assert.equal(compareDocumentSources(saved, readback).difference?.total, 1);
});

test('text that is not File Source is compared verbatim', () => {
    assert.deepEqual(compareDocumentSources('plain source', 'plain source'), { equal: true });
    assert.deepEqual(compareDocumentSources('plain source', 'other source'), { equal: false });
});

test('a schematic ATTR zIndex is not compared (loading rewrites null to -2, -1, 0 or 2); its value is', () => {
    const attr = (zIndex: unknown, value = '') =>
        `{"type":"ATTR","id":"e7","ticket":3}||{"parentId":"e5","key":"Unique ID","value":"${value}","keyVisible":false,"valueVisible":false,"zIndex":${JSON.stringify(zIndex)}}`;
    const sch = (...records: string[]) => source('{"type":"DOCHEAD"}||{"docType":"SCH_PAGE","uuid":"page-1"}', ...records);
    assert.deepEqual(compareDocumentSources(sch(attr(null)), sch(attr(-2))), { equal: true });
    assert.deepEqual(compareDocumentSources(sch(attr(null)), sch(attr(0))), { equal: true });
    assert.deepEqual(compareDocumentSources(sch(attr(null)), sch(attr(2))), { equal: true });
    assert.deepEqual(compareDocumentSources(sch(attr(null)), sch(attr(-2, 'x'))).difference?.changed, { ATTR: 1 });
});
