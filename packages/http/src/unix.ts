import { once } from "node:events";
import { chmod, chown, lstat, unlink } from "node:fs/promises";
import type { Server } from "node:http";
import { connect } from "node:net";
import { dirname } from "node:path";
import { err, ok, type Result } from "@fusion/catalog-contracts";

export type SocketError = "UNSAFE_MOUNT" | "SOCKET_OCCUPIED" | "SOCKET_UNAVAILABLE";

function stale(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path);
    const finish = (result: boolean) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(500, () => finish(false));
    socket.once("connect", () => finish(false));
    socket.once("error", (cause) => finish("code" in cause && cause.code === "ECONNREFUSED"));
  });
}

/** Recover a killed listener only. Never replace a live socket, symlink or ordinary file. */
async function vacant(path: string, uid: number, gid: number): Promise<boolean> {
  try {
    const saved = await lstat(path);
    if (!saved.isSocket() || saved.uid !== uid || saved.gid !== gid || !(await stale(path))) return false;
    const current = await lstat(path);
    if (saved.ino !== current.ino || saved.dev !== current.dev) return false;
    await unlink(path);
    return true;
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return true;
    throw cause;
  }
}

async function rollback(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

/** Bind an HTTP server only in its pre-provisioned mount. Gate requests until
 * this succeeds. Closing the listener also unlinks the socket. */
export async function listenUnix(
  server: Server,
  path: string,
  groups: Set<number> = new Set(),
): Promise<Result<void, SocketError>> {
  const directory = dirname(path);
  try {
    const mount = await lstat(directory);
    const { uid, gid } = mount;
    if (
      !mount.isDirectory() ||
      uid === 0 ||
      uid !== process.geteuid?.() ||
      gid === 0 ||
      (mount.mode & 0o7777) !== 0o750 ||
      groups.has(gid) ||
      Buffer.byteLength(path) > 107
    )
      return err("UNSAFE_MOUNT");
    if (!(await vacant(path, uid, gid))) return err("SOCKET_OCCUPIED");
    server.listen(path);
    await once(server, "listening");
    await chown(path, uid, gid);
    await chmod(path, 0o660);
    const socket = await lstat(path);
    if (!socket.isSocket() || socket.uid !== uid || socket.gid !== gid || (socket.mode & 0o7777) !== 0o660) {
      await rollback(server);
      return err("UNSAFE_MOUNT");
    }
    groups.add(gid);
    return ok(undefined);
  } catch (cause) {
    await rollback(server);
    if (cause instanceof Error && "code" in cause) return err("SOCKET_UNAVAILABLE");
    throw cause;
  }
}
