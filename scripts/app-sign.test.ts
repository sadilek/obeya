import { expect, test } from 'bun:test';
import { pickIdentity } from './app-sign';

const DEV = '798B016C938F5C9D4FA1C87C89D6DD3D55CA6662';
const ID = '60BE00276DE96D9DB994F4CD0540D6D48B19B211';
const line = (n: number, hash: string, name: string) => `  ${n}) ${hash} "${name}"`;

test('an Apple Development certificate goes before a Developer ID one', () => {
  const found = [line(1, ID, 'Developer ID Application: A Person (TEAM1)'), line(2, DEV, 'Apple Development: A Person (TEAM2)'), '     2 valid identities found'].join('\n');
  expect(pickIdentity(found)).toBe(DEV);
});

test('a Developer ID certificate is taken where there is no Apple Development one', () => {
  const found = [line(1, 'A'.repeat(40), 'Apple Distribution: A Person (TEAM1)'), line(2, ID, 'Developer ID Application: A Person (TEAM1)'), '     2 valid identities found'].join('\n');
  expect(pickIdentity(found)).toBe(ID);
});

test('without either the app stays signed ad hoc', () => {
  expect(pickIdentity('     0 valid identities found\n')).toBeUndefined();
  expect(pickIdentity(line(1, 'B'.repeat(40), 'Apple Distribution: A Person (TEAM1)'))).toBeUndefined();
});
