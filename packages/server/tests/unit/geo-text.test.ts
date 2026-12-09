import { describe, expect, it } from 'vitest';
import { coordText, summarizePlaces, textOf } from '../../src/tools/shared/geo.js';

describe('text from API values', () => {
  it('textOf keeps strings and numbers and falls back for anything else', () => {
    expect(textOf('Main St')).toBe('Main St');
    expect(textOf(42)).toBe('42');
    expect(textOf(undefined, '?')).toBe('?');
    expect(textOf({ label: 'x' })).toBe('');
  });

  it('coordText needs numeric lat and lng', () => {
    expect(coordText({ lat: 1.28, lng: 103.85 })).toBe('(1.28, 103.85)');
    expect(coordText({ lat: '1.28', lng: '103.85' })).toBe('(1.28, 103.85)');
    expect(coordText({ lat: 1.28 })).toBe('');
    expect(coordText({ lat: 'n/a', lng: 2 })).toBe('');
    expect(coordText(undefined)).toBe('');
  });

  it('summarizePlaces never prints undefined or [object Object]', () => {
    const text = summarizePlaces({
      items: [
        { title: 'Cafe', address: { label: { nested: true } } },
        { position: { lat: 1, lng: 2 } },
      ],
    });
    expect(text).toBe('2 results found:\n1. Cafe\n2. unknown (1, 2)');
  });
});
