import { BOOL, BYTES_U8, F64, STRING, bytesOf } from "../ir.js";
import { defineLibFnSignatures } from "./shared.js";

const BYTES_I32 = bytesOf("i32");
const BYTES_U32 = bytesOf("u32");

/** The raw POSIX syscall builtin call slots (@scriptc/experimental).
 * Every builtin here is @nothrow: errors return negative -errno (or a
 * 0-length external view for posix.mmapShared). */
export const posixSignatures = defineLibFnSignatures({
  "posix.sigusr1": { argTypes: [], result: F64 },
  "posix.isAbsPath": { argTypes: [STRING], result: BOOL },
  "posix.verifyFd": { argTypes: [F64], result: F64 },
  "posix.verifyUnixSocketFd": { argTypes: [F64], result: F64 },
  "posix.verifyUnixListenerFd": { argTypes: [F64], result: F64 },
  "posix.verifyUnixDgramFd": { argTypes: [F64], result: F64 },
  "posix.verifySharedMemFd": { argTypes: [F64], result: F64 },
  "posix.verifyLockFd": { argTypes: [F64], result: F64 },
  "posix.verifyTcpListenerFd": { argTypes: [F64], result: F64 },
  "posix.adoptChildPid": { argTypes: [F64], result: F64 },
  "posix.close": { argTypes: [F64], result: F64 },
  "posix.dup": { argTypes: [F64], result: F64 },
  "posix.setCloexec": { argTypes: [F64, F64], result: F64 },
  "posix.getCloexec": { argTypes: [F64], result: F64 },
  "posix.setNonblock": { argTypes: [F64, F64], result: F64 },
  "posix.read": { argTypes: [F64, BYTES_U8, F64, F64], result: F64 },
  "posix.write": { argTypes: [F64, BYTES_U8, F64, F64], result: F64 },
  "posix.pipeCloexec": { argTypes: [BYTES_I32], result: F64 },
  "posix.openFile": { argTypes: [STRING, F64, F64], result: F64 },
  "posix.unlink": { argTypes: [STRING], result: F64 },
  "posix.chmod": { argTypes: [STRING, F64], result: F64 },
  "posix.ftruncate": { argTypes: [F64, F64], result: F64 },
  "posix.geteuid": { argTypes: [], result: F64 },
  "posix.getegid": { argTypes: [], result: F64 },
  "posix.getpid": { argTypes: [], result: F64 },
  "posix.socketpairUnix": { argTypes: [BYTES_I32], result: F64 },
  "posix.socketpairUnixDgram": { argTypes: [BYTES_I32], result: F64 },
  "posix.sendtoUnixDgram": { argTypes: [STRING, BYTES_U8, F64, F64], result: F64 },
  "posix.bindTcpListener": { argTypes: [STRING, F64, F64], result: F64 },
  "posix.getsocknameTcp": { argTypes: [F64, BYTES_U8, BYTES_I32], result: F64 },
  "posix.eventfdCreate": { argTypes: [], result: F64 },
  "posix.pidfdOpen": { argTypes: [F64], result: F64 },
  "posix.bindUnixListener": { argTypes: [STRING, F64, F64], result: F64 },
  "posix.connectUnix": { argTypes: [STRING, F64], result: F64 },
  "posix.acceptUnix": { argTypes: [F64, BYTES_U32], result: F64 },
  "posix.peerCredUnix": { argTypes: [F64, BYTES_U32], result: F64 },
  "posix.sendmsgUnix": { argTypes: [F64, BYTES_U8, F64, F64, BYTES_I32, F64], result: F64 },
  "posix.recvmsgUnix": {
    argTypes: [F64, BYTES_U8, F64, F64, BYTES_I32, F64, BYTES_I32],
    result: F64,
  },
  "posix.peekUnix": { argTypes: [F64], result: F64 },
  "posix.shutdownUnix": { argTypes: [F64, F64], result: F64 },
  "posix.pollFd": { argTypes: [F64, F64, F64], result: F64 },
  "posix.shmCreateAnon": { argTypes: [F64], result: F64 },
  "posix.mmapShared": { argTypes: [F64, F64], result: BYTES_U8 },
  "posix.munmapShared": { argTypes: [BYTES_U8], result: F64 },
  "posix.spawnInheriting": {
    argTypes: [STRING, BYTES_U8, F64, BYTES_U8, F64, BYTES_I32, F64, F64, BYTES_I32],
    result: F64,
  },
  "posix.waitpidNonblock": { argTypes: [F64, BYTES_I32], result: F64 },
  "posix.waitPidExit": { argTypes: [F64, F64, BYTES_I32], result: F64 },
  "posix.kill": { argTypes: [F64, F64], result: F64 },
  "posix.execReplace": { argTypes: [STRING, BYTES_U8, F64, BYTES_I32, F64], result: F64 },
  "posix.argvRaw": { argTypes: [BYTES_U8, BYTES_I32], result: F64 },
  "posix.getenv": { argTypes: [STRING, BYTES_U8], result: F64 },
});
