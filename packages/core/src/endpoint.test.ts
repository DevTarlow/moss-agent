import {describe, expect, it} from 'vitest';

import {
  DEFAULT_MODEL_URL,
  EndpointError,
  endpointOrigin,
  normaliseEndpoint,
} from './endpoint.js';

describe('normaliseEndpoint', () => {
  it('puts /v1 back on an address that names no path', () => {
    expect(normaliseEndpoint('http://127.0.0.1:8080')).toBe(
      'http://127.0.0.1:8080/v1',
    );
  });

  it('keeps a path the person typed', () => {
    expect(normaliseEndpoint('http://127.0.0.1:8080/v1/chat')).toBe(
      'http://127.0.0.1:8080/v1/chat',
    );
  });

  it('drops a trailing slash, which is the same endpoint', () => {
    expect(normaliseEndpoint('http://127.0.0.1:8080/v1/')).toBe(
      'http://127.0.0.1:8080/v1',
    );
  });

  it('assumes http, because this is a loopback address', () => {
    expect(normaliseEndpoint('127.0.0.1:8080')).toBe(
      'http://127.0.0.1:8080/v1',
    );
  });

  it('drops a query and a fragment, which no server reads', () => {
    expect(normaliseEndpoint('http://127.0.0.1:8080/v1?x=1#y')).toBe(
      'http://127.0.0.1:8080/v1',
    );
  });

  it('answers the default for a blank field rather than an empty request', () => {
    expect(normaliseEndpoint('   ')).toBe(DEFAULT_MODEL_URL);
  });

  it('refuses what is not an address, in a sentence', () => {
    expect(() => normaliseEndpoint('http://')).toThrow(EndpointError);
  });
});

describe('endpointOrigin', () => {
  it('drops the path, because /props sits above it', () => {
    expect(endpointOrigin('http://127.0.0.1:8080/v1')).toBe(
      'http://127.0.0.1:8080',
    );
  });
});
