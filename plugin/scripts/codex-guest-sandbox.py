"""Exec Codex with a deny-by-default Landlock filesystem policy."""

import ctypes
import os
from pathlib import Path
import platform
import stat
import sys


CREATE_RULESET = 444
ADD_RULE = 445
RESTRICT_SELF = 446
GET_RULESET_VERSION = 1
PATH_BENEATH = 1
NET_PORT = 2
SET_NO_NEW_PRIVS = 38
SET_PDEATHSIG = 1

EXECUTE = 1 << 0
WRITE_FILE = 1 << 1
READ_FILE = 1 << 2
READ_DIR = 1 << 3
REMOVE_DIR = 1 << 4
REMOVE_FILE = 1 << 5
MAKE_DIR = 1 << 7
MAKE_REG = 1 << 8
REFER = 1 << 13
TRUNCATE = 1 << 14
IOCTL_DEV = 1 << 15
READ_TREE = READ_FILE | READ_DIR
PRIVATE_TREE = READ_TREE | WRITE_FILE | REMOVE_DIR | REMOVE_FILE | MAKE_DIR | MAKE_REG | REFER | TRUNCATE
BIND_TCP = 1 << 0
CONNECT_TCP = 1 << 1

SYSTEM_FILES = (
    "/etc/hosts",
    "/etc/nsswitch.conf",
    "/etc/resolv.conf",
    "/etc/ssl/openssl.cnf",
    "/etc/localtime",
    "/etc/pki/tls/cert.pem",
    "/dev/null",
    "/dev/urandom",
)
CERTIFICATE_DIRS = (
    "/etc/ssl/certs",
    "/etc/pki/ca-trust/extracted",
    "/usr/share/ca-certificates",
)

libc = ctypes.CDLL(None, use_errno=True)


class Ruleset(ctypes.Structure):
    _fields_ = [("fs_access", ctypes.c_uint64), ("net_access", ctypes.c_uint64)]


class PathRule(ctypes.Structure):
    _pack_ = 1
    _fields_ = [("access", ctypes.c_uint64), ("parent_fd", ctypes.c_int)]


class NetPortRule(ctypes.Structure):
    _fields_ = [("access", ctypes.c_uint64), ("port", ctypes.c_uint64)]


def checked(result):
    if result < 0:
        raise OSError(ctypes.get_errno(), "sandbox syscall failed")
    return result


def add_path(ruleset_fd, path, access):
    fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
    try:
        rule = PathRule(access, fd)
        checked(libc.syscall(ADD_RULE, ruleset_fd, PATH_BENEATH, ctypes.byref(rule), 0))
    finally:
        os.close(fd)


def restrict_files_and_network(codex_path, work_dir, auth_dir):
    if platform.system() != "Linux" or platform.machine() not in ("x86_64", "aarch64"):
        raise RuntimeError("unsupported platform")
    abi = checked(libc.syscall(CREATE_RULESET, None, 0, GET_RULESET_VERSION))
    if abi < 4:
        raise RuntimeError("Landlock ABI 4 is required")
    handled = TRUNCATE | (TRUNCATE - 1)
    if abi >= 5:
        handled |= IOCTL_DEV
    ruleset = Ruleset(handled, BIND_TCP | CONNECT_TCP)
    fd = checked(libc.syscall(CREATE_RULESET, ctypes.byref(ruleset), ctypes.sizeof(ruleset), 0))
    try:
        add_path(fd, codex_path, EXECUTE | READ_FILE)
        add_path(fd, work_dir, PRIVATE_TREE)
        add_path(fd, auth_dir, PRIVATE_TREE)
        for path in SYSTEM_FILES:
            if Path(path).exists():
                access = READ_FILE | WRITE_FILE if path == "/dev/null" else READ_FILE
                add_path(fd, path, access)
        for path in CERTIFICATE_DIRS:
            if Path(path).is_dir():
                add_path(fd, path, READ_TREE)
        https = NetPortRule(CONNECT_TCP, 443)
        checked(libc.syscall(ADD_RULE, fd, NET_PORT, ctypes.byref(https), 0))
        checked(libc.prctl(SET_NO_NEW_PRIVS, 1, 0, 0, 0))
        checked(libc.syscall(RESTRICT_SELF, fd, 0))
    finally:
        os.close(fd)


def private_directory(path):
    resolved = Path(path).resolve(strict=True)
    details = resolved.stat()
    if not stat.S_ISDIR(details.st_mode) or details.st_uid != os.geteuid() or details.st_mode & 0o077:
        raise RuntimeError("expected a dedicated private directory")
    return resolved


def main():
    if os.geteuid() == 0:
        raise RuntimeError("guest execution must use an unprivileged user")
    parent_pid = os.getppid()
    checked(libc.prctl(SET_PDEATHSIG, 9, 0, 0, 0))
    if os.getppid() != parent_pid or parent_pid == 1:
        raise RuntimeError("guest execution parent exited")
    codex = Path(sys.argv[1]).resolve(strict=True)
    work = private_directory(sys.argv[2])
    auth = private_directory(sys.argv[3])
    if work == auth or work.is_relative_to(auth) or auth.is_relative_to(work):
        raise RuntimeError("guest work and auth directories must be separate")
    os.umask(0o077)
    os.chdir(work)
    env = {
        "HOME": str(work),
        "CODEX_HOME": str(auth),
        "TMPDIR": str(work),
        "XDG_CACHE_HOME": str(work / "cache"),
        "XDG_CONFIG_HOME": str(work / "config"),
        "XDG_DATA_HOME": str(work / "data"),
        "XDG_STATE_HOME": str(work / "state"),
        "PATH": str(codex.parent),
        "LANG": "C.UTF-8",
    }
    restrict_files_and_network(codex, work, auth)
    os.execve(codex, [str(codex), *sys.argv[4:]], env)


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, IndexError):
        print("Guest sandbox startup failed.", file=sys.stderr)
        raise SystemExit(125)
