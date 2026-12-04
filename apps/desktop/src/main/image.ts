/**
 * The picture maker: one HTTP call to whichever endpoint the capability names.
 *
 * The OpenAI-compatible images endpoint is the shape this speaks, because it is
 * the one hosted provider already in the catalogue and the one a local server
 * most often imitates. Nothing is started, downloaded or polled: the address and
 * the key come from the same config the chat endpoint uses, and an endpoint that
 * does not answer is a sentence in the tool result.
 *
 * `ImageGenerationProvider` is the port (in `@marimo/agent`); this is the half
 * that knows about HTTP and keys, which is why it lives in the main process.
 */
import type {
  GeneratedImage,
  ImageGenerationProvider,
  ImageGenerationRequest,
} from '@marimo/agent';

/** What drawing needs from the endpoint, resolved per call so a change applies. */
export interface ImageEndpoint {
  baseUrl: string;
  model: string;
  apiKey: string;
}

export interface RemoteImageProviderOptions {
  /** The endpoint the `image` capability names, or undefined. */
  resolve: () => Promise<ImageEndpoint | undefined>;
  /** Injected in tests; production uses the global fetch. */
  fetch?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 120_000;

export class RemoteImageProvider implements ImageGenerationProvider {
  constructor(private readonly options: RemoteImageProviderOptions) {}

  async generate(request: ImageGenerationRequest): Promise<GeneratedImage> {
    const endpoint = await this.options.resolve();
    if (endpoint === undefined) {
      throw new Error(
        'No picture maker is set up. Choose one in Settings → Capabilities.',
      );
    }
    const fetchImpl = this.options.fetch ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
    /* The turn's own stop wins over the timeout, and either cancels the request. */
    const onAbort = (): void => controller.abort();
    request.signal?.addEventListener('abort', onAbort, {once: true});
    try {
      const response = await fetchImpl(
        `${endpoint.baseUrl.replace(/\/+$/u, '')}/images/generations`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(endpoint.apiKey.length === 0
              ? {}
              : {authorization: `Bearer ${endpoint.apiKey}`}),
          },
          body: JSON.stringify({
            model: endpoint.model,
            prompt: request.prompt,
            n: 1,
            size: '1024x1024',
            response_format: 'b64_json',
          }),
          signal: controller.signal,
        },
      );
      if (!response.ok) {
        const detail = (await response.text().catch(() => '')).slice(0, 300);
        throw new Error(
          `The picture maker answered ${String(response.status)}${
            detail.length === 0 ? '' : `: ${detail}`
          }`,
        );
      }
      const body = (await response.json()) as {
        data?: Array<{b64_json?: string}>;
      };
      const encoded = body.data?.[0]?.b64_json;
      if (encoded === undefined || encoded.length === 0) {
        throw new Error(
          'The picture maker answered without a picture. Check that the model ' +
            'it names can draw.',
        );
      }
      return {bytes: Buffer.from(encoded, 'base64'), mime: 'image/png'};
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', onAbort);
    }
  }
}
