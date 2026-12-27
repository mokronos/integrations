#!/bin/bash
# Claude Code hands every shell command of an eval to this script as one argument.
# The command sees the system's programs, the run's own folders and the sandbox gateway, and nothing else:
# no home directory, no credentials, no network.
set -euo pipefail

exec bwrap \
  --unshare-all --die-with-parent --new-session \
  --ro-bind /usr /usr --ro-bind /etc /etc \
  --symlink usr/bin /bin --symlink usr/bin /sbin --symlink usr/lib /lib --symlink usr/lib /lib64 \
  --proc /proc --dev /dev --tmpfs /tmp --dir /home/agent \
  --bind "$JAIL_RUN" "$JAIL_RUN" --bind "$JAIL_RUN/gateway.sock" /run/gateway.sock --chdir "$PWD" \
  --clearenv \
  --setenv HOME /home/agent --setenv USER agent --setenv LANG C.UTF-8 --setenv TERM dumb \
  --setenv PATH "$JAIL_RUN/bin:/usr/bin" \
  --setenv INTEGRATIONS_HOME "$JAIL_RUN/agent" \
  /bin/bash -c '
    (socat "TCP-LISTEN:$1,bind=127.0.0.1,fork,reuseaddr" UNIX-CONNECT:/run/gateway.sock 2>/dev/null &)
    until (: < "/dev/tcp/127.0.0.1/$1") 2>/dev/null; do sleep 0.01; done
    eval "$2"
  ' bash "$JAIL_PORT" "$1"
