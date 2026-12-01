// Only skip the Unix assertion, not the surrounding storage/security test.
export function posixModes(ctx, check) {
  return ctx.test(
    'POSIX mode bits',
    {
      skip:
        process.platform === 'win32' && 'NTFS uses ACLs; stat.mode is not a privacy or executable-bit check.',
    },
    check
  );
}
export const noUnixSignal =
  process.platform === 'win32' && 'Windows TerminateProcess does not deliver POSIX process signals.';
