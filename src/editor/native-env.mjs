// Native helpers need platform/runtime paths, not provider or bot credentials.
export function nativeEnvironment(extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|COMPUTERNAME|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|CUDA_VISIBLE_DEVICES|CUDA_PATH|CUDA_MODULE_LOADING|LD_LIBRARY_PATH|DYLD_LIBRARY_PATH)$/i.test(key)));
  return Object.assign(env, extra);
}
