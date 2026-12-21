declare function lock(file: string, options: { realpath: false }): Promise<() => Promise<void>>

declare const properLockfile: {
  lock: typeof lock
}

export default properLockfile
