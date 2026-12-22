import { describe, expect, it } from 'vitest';

import { formatTlsFront, parseTlsFront } from '../tls-front.js';

describe('parseTlsFront', () => {
  it('reads a DNS name and a port, trimmed and lower-cased', () => {
    expect(parseTlsFront('  Node.Example.ORG:443 ')).toEqual({ name: 'node.example.org', port: 443 });
    expect(formatTlsFront(parseTlsFront('Node.Example.ORG:65535')!)).toBe('node.example.org:65535');
  });

  const refused: Array<[why: string, value: unknown]> = [
    ['no port', 'node.example.org'],
    ['an empty port', 'node.example.org:'],
    ['port 0', 'node.example.org:0'],
    ['a port past 65535', 'node.example.org:65536'],
    ['no name', ':443'],
    ['a pasted URL', 'https://node.example.org:443'],
    ['a path after the port', 'node.example.org:443/x'],
    ['an IPv4 literal', '203.0.113.5:443'],
    ['a name a browser reads as an IPv4 address', 'node.1:443'],
    ['an IPv6 literal', '[2001:db8::1]:443'],
    ['not a string', 443],
  ];
  it.each(refused)('refuses %s', (_why, value) => {
    expect(parseTlsFront(value)).toBeNull();
  });
});
