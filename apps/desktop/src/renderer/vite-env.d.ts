/// <reference types="vite/client" />

/*
 * Vite's own ambient types, which the renderer project does not inherit: its
 * `types` array is empty on purpose, because a window that can see Node's types
 * can be written as though it had Node. The reference is explicit so the one
 * thing that is genuinely the bundler's — a stylesheet import, and `import.meta`
 * — is declared without opening the rest.
 */
