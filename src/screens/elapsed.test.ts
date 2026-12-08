import { describe, expect, test } from 'bun:test';
import { formatElapsed } from './elapsed';

describe('formatElapsed', () => {
  test('seconds below a minute', () => {
    expect(formatElapsed(0)).toBe('0s');
    expect(formatElapsed(45)).toBe('45s');
    expect(formatElapsed(59)).toBe('59s');
  });

  test('carries into minutes', () => {
    expect(formatElapsed(60)).toBe('1m 0s');
    expect(formatElapsed(184)).toBe('3m 4s');
    expect(formatElapsed(3599)).toBe('59m 59s');
  });

  test('carries into hours', () => {
    expect(formatElapsed(3600)).toBe('1h 0m');
    expect(formatElapsed(3972)).toBe('1h 6m');
    expect(formatElapsed(86399)).toBe('23h 59m');
  });

  test('carries into days', () => {
    expect(formatElapsed(86400)).toBe('1d 0h');
    expect(formatElapsed(97560)).toBe('1d 3h');
  });

  test('clamps junk input', () => {
    expect(formatElapsed(-5)).toBe('0s');
    expect(formatElapsed(90.9)).toBe('1m 30s');
  });
});
