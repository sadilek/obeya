import { describe, expect, test } from 'bun:test';
import { keptOn, poolHost, roomOn, takenUp } from '../core/pool';
import type { Item, PoolHost, RepoRef } from '../core/types';
import { machinesFor, standing } from './machinePick';
import { t } from './strings';

const host = (h: Partial<PoolHost>): PoolHost => ({ name: 'gpu-box', slots: 2, total: 3, cards: [], busy: [], workspaces: [], ...h });

describe('the machines a card may choose from', () => {
  const machines = [{ name: 'desk', host: null }, { name: 'gpu-box', host: 'gpu-box' }];
  const repo = { id: 'home', name: 'Home', path: '/r', branch: 'main', machines } as RepoRef;
  const card = (i: Partial<Item> = {}) => ({ id: 'a', kind: 'task', state: 'planned', ...i }) as Item;

  test("are its repository's, where there are several and no work of it lies on one yet", () => {
    expect(machinesFor(card(), repo)).toEqual(machines);
    expect(machinesFor(card(), { ...repo, machines: [machines[1]!] })).toEqual([]);
    expect(machinesFor(card(), undefined)).toEqual([]);
    expect(machinesFor(card({ workspace: 'gpu-box:/ws/1' }), repo)).toEqual([]);
    expect(machinesFor(card({ keptIn: '/ws/1' }), repo)).toEqual([]);
    expect(machinesFor(card({ kind: 'project' }), repo)).toEqual([]);
  });

  test('have room for as many new cards as free clones that are not blocked, and free slots', () => {
    expect(roomOn(host({}))).toBe(2);
    expect(roomOn(host({ cards: ['a', 'b'], busy: ['a'] }))).toBe(1);
    expect(roomOn(host({ cards: ['a', 'b'], busy: ['a', 'b'] }))).toBe(0);
    expect(takenUp(host({ cards: ['a', 'b'], busy: ['a', 'b'] }))).toBe(false);
    expect(poolHost([host({ name: 'desk', here: true }), host({})], 'gpu-box')?.name).toBe('gpu-box');
    expect(poolHost([host({ name: 'desk', here: true }), host({})], null)?.name).toBe('desk');
    expect(takenUp(host({ cards: ['a', 'b'], blocked: [{ path: '/ws/3', why: 'unreachable' }] as PoolHost['blocked'] }))).toBe(true);
  });

  test("hold a card's work by where its branch is kept", () => {
    const hosts = [host({ name: 'desk', here: true }), host({})];
    expect(['gpu-box:/ws/1', '/ws/1', 'C:\\ws\\1'].map((at) => keptOn(hosts, at)?.name)).toEqual(['gpu-box', 'desk', 'desk']);
  });

  test('always have room in worktrees without a number of slots', () => {
    const here = host({ here: true, worktrees: true, unlimited: true, slots: 0, total: 0, cards: ['a'], busy: ['a'] });
    expect([roomOn(here), takenUp(here)]).toEqual([Infinity, false]);
    expect(standing(here)).toBe(t.machinePick.noLimit);
    // with a number, only slots can be short
    expect(standing({ ...here, unlimited: undefined, slots: 1, total: 1 })).toBe(t.machinePick.noSlot);
    expect(standing(host({ total: 1, cards: ['a'] }))).toBe(t.machinePick.noWorkspace);
  });
});
