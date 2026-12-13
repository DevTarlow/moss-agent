/**
 * Where a turn is sent.
 *
 * The endpoint is the person's own server. The app never starts one and never
 * guesses at a port, so all it can do here is read the address they typed and
 * normalise the shapes people actually type. Two rules, both of which are about
 * an address that looks fine and is not:
 *
 * - A blank path becomes `/v1`. llama.cpp serves the OpenAI API under `/v1`, and
 *   "http://127.0.0.1:8080" is how its own documentation introduces the server,
 *   so that is the address most people will paste.
 * - A missing scheme becomes `http`. This is a loopback address, not a public
 *   one; https against a plain server fails with a handshake error nobody can
 *   read, and the fix would not be obvious from the message.
 *
 * `endpointOrigin` exists for `/props`, which is an engine endpoint at the
 * server's *root* and not under `/v1`. Asking `<url>/props` is a 404 on the one
 * server this app is tested against, and the window would then report an unknown
 * context window and an unknown chat template with nothing to explain why.
 */

/** The address a fresh install points at, and the one the guide recommends. */
export const DEFAULT_MODEL_URL = 'http://127.0.0.1:8080/v1';

/** A sentence for the settings card, never a stack trace. */
export class EndpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EndpointError';
  }
}

/**
 * The address a request goes to, with the path people leave out put back.
 *
 * A query string and a fragment are dropped rather than carried: neither is
 * read by the server, and keeping one would make two identical endpoints look
 * like different entries in a settings file.
 */
export function normaliseEndpoint(input: string): string {
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    return DEFAULT_MODEL_URL;
  }

  const withScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;

  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new EndpointError(`"${input}" is not a web address.`);
  }

  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = path.length === 0 ? '/v1' : path;
  url.search = '';
  url.hash = '';
  return url.toString().replace(/\/$/, '');
}

/** The scheme and host of an endpoint, for the endpoints that sit above `/v1`. */
export function endpointOrigin(input: string): string {
  return new URL(normaliseEndpoint(input)).origin;
}
