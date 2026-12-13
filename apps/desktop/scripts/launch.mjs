/*
 * The one flag a launcher sometimes has to add.
 *
 * Electron needs a sandbox, and the sandbox needs a `chrome-sandbox` helper that is
 * owned by root with mode 4755. Where unprivileged user namespaces are available it
 * uses those instead and never looks at the helper; on a GitHub runner they are
 * restricted, so it falls back to the helper, finds one a `pnpm install` created under
 * an ordinary account, and aborts before it draws anything:
 *
 *   The SUID sandbox helper binary was found, but is not configured correctly.
 *
 * `--no-sandbox` is the way out, and `MOSS_NO_SANDBOX=1` is how this repository asks
 * for it. The rule lives here rather than in each launcher because it has already
 * drifted once: `dev` and `packaged` took the flag and `verify` did not, so CI set an
 * environment variable that nothing downstream read.
 *
 * It is an escape hatch for a build machine, not a setting the app has: the packaged
 * build never passes it, and nothing in `src` reads the variable.
 */
export function withSandboxFlag(args) {
  return process.env.MOSS_NO_SANDBOX === '1'
    ? [...args, '--no-sandbox']
    : [...args];
}
