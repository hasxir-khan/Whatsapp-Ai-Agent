// An existing configured hosted installation keeps its old mount. The dedicated
// command is unconditionally local; no worker ever dispatches to a controller.
export function useLocalControl(env) {
  if (!/^(?:1|true|on|yes)$/i.test(String(env.PLATFORM_ENABLED || '').trim())) return false;
  if (env.TENANT_WORKER_MODE || env.LOCAL_CONTROL_WORKER === '1') return false;
  if (env.PLATFORM_MODE === 'local') return true;
  if (env.PLATFORM_MODE && env.PLATFORM_MODE !== 'hosted')
    throw Error('Unknown PLATFORM_MODE (local or hosted).');
  return (
    !env.PLATFORM_MODE && !env.PLATFORM_SECRET && !env.PLATFORM_PUBLIC_URL && env.NODE_ENV !== 'production'
  );
}
