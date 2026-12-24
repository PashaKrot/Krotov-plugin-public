#!/usr/bin/python3 -Es
"""Manage only the paired assistant's systemd user unit from an admin session."""
import os
import pwd
import subprocess
import sys

from root_backend import load_config

UNIT = 'krotov-telegram.service'


def control(config, action):
    if config.sandbox != 'danger-full-access' or action not in ('status', 'start', 'restart'):
        raise ValueError('Admin profile and a supported action are required')
    user = pwd.getpwnam(config.assistant_user)
    if user.pw_uid == 0 or user.pw_gid == 0:
        raise ValueError('Expected an unprivileged assistant account')
    args = ['show', '--property=LoadState,ActiveState,SubState,Result,MainPID,NRestarts'] if action == 'status' else [action]
    return subprocess.run(
        ['/usr/bin/systemctl', '--user', '--no-pager', *args, UNIT],
        cwd='/', stdin=subprocess.DEVNULL, timeout=100, check=False,
        user=user.pw_uid, group=user.pw_gid, extra_groups=[],
        env={'PATH': '/usr/bin:/bin', 'XDG_RUNTIME_DIR': f'/run/user/{user.pw_uid}'},
    ).returncode


if __name__ == '__main__':
    if os.geteuid() != 0 or len(sys.argv) != 2:
        sys.exit('Run as administrator: assistant-control.py status|start|restart')
    try:
        sys.exit(control(load_config(), sys.argv[1]))
    except (OSError, KeyError, ValueError, subprocess.TimeoutExpired):
        sys.exit('Check the admin profile, assistant account and systemd user manager.')
