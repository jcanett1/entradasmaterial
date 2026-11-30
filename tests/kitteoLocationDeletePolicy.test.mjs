import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const code = ts.transpileModule(readFileSync(new URL('../src/lib/kitteoLocationDeletePolicy.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const { canDeleteKitteoLocation } = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);

test('permite borrar una locación disponible sin números ni artículos asignados', () => {
  assert.equal(canDeleteKitteoLocation({ status: 'disponible', part_number: null, items: [] }), true);
  assert.equal(canDeleteKitteoLocation({ status: 'disponible' }), true);
  assert.equal(canDeleteKitteoLocation({ status: 'disponible', part_number: '   ', items: [] }), true);
});

test('no permite borrar una locación ocupada, aunque no tenga números visibles', () => {
  assert.equal(canDeleteKitteoLocation({ status: 'ocupado', part_number: null, items: [] }), false);
});

test('no permite borrar una locación disponible con número de parte heredado', () => {
  assert.equal(canDeleteKitteoLocation({ status: 'disponible', part_number: 'PXG-123', items: [] }), false);
});

test('no permite borrar una locación disponible con artículos asignados', () => {
  assert.equal(canDeleteKitteoLocation({ status: 'disponible', part_number: null, items: [{ part_number: 'PXG-123' }] }), false);
});
