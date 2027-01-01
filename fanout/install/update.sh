#!/bin/sh
set -eu
umask 077
cd "$HOME/.local/lib/agent-ops/app"
links() {
    bin=$HOME/.local/bin
    target=$HOME/.local/lib/agent-ops/app/active/fanout
    units=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
    mkdir -p "$bin"
    for name in fanout agent-ops; do
        path=$bin/$name
        current=$(readlink -m "$path")
        if [ ! -e "$path" ] && [ ! -L "$path" ]; then
            ln -sT "$target" "$path"
        elif [ "$(readlink "$path" 2>/dev/null)" = "$target" ]; then
            continue
        elif [ "$name" = agent-ops ] && [ -L "$path" ] &&
            [ "${current%/*/*}" = "$HOME/.local/lib/agent-ops/maintenance" ] &&
            [ "${current##*/}" = maintain.py ]; then
            timers=
            for timer in agent-ops-maintain.timer agent-ops-release.timer; do
                if [ -L "$units/timers.target.wants/$timer" ] ||
                    systemctl --user is-enabled "$timer" >/dev/null 2>&1; then
                    timers="$timers $timer"
                fi
            done
            if [ -n "$timers" ]; then
                if [ ! -f maintain-notified ]; then
                    echo "Kept the old launcher. Run systemctl --user disable --now$timers then ~/.local/bin/fanout update."
                    touch maintain-notified
                fi
            else
                ln -sfnT "$target" "$path"
                rm -f maintain-notified link-notice
            fi
        else
            echo "Kept the existing $path. The new program is $target."
        fi
    done
}

if [ "${1-}" = links ]; then links; exit 0; fi
[ /proc/self/fd/0 -ef lock ] || exec 0>>lock
flock -n 0 || exit 0

# The first and last fields stay fixed so recovery needs no JSON tool.
save() {
    printf '{"pending":"%s",%s\n' "$1" "$rest" >state.next
    sync state.next
    mv -Tf state.next state.json
    sync .
}
json='{"pending":"","highest":"","hash":"","auto":false,"failed":[]}'
case "$(cat state.json 2>/dev/null)" in '{"pending":"'*'"failed":['*']}'*) json=$(cat state.json) ;; esac
pending=${json#*:\"}
pending=${pending%%\"*}
rest=${json#*,}

restore() {
    if [ -z "$pending" ]; then
        [ -x previous/fanout ] && [ ! previous -ef active ] || { echo 'No previous version.'; exit 0; }
        pending=$(basename "$(readlink previous)")
        failed=$(basename "$(readlink active)")
        case "$rest" in *'[]}' ) comma= ;; *) comma=, ;; esac
        rest=${rest%]*}$comma\"$failed\"]}
        save "$pending"
    fi
    case "$pending" in ''|.*|*[!a-zA-Z0-9._-]*) exit 1 ;; esac
    old=versions/$pending
    test -x "$old/fanout"
    ln -sfnT "$old" active.next
    mv -Tf active.next active
    mkdir -p skill
    cp "$old/skill/SKILL.md" skill/next
    mv -Tf skill/next skill/SKILL.md
    rm -f misses
    sync -f .
    save ''
    links
    echo "Restored $pending."
    exit 0
}

[ -z "$pending" ] || restore
case ${1-} in
    rollback) restore ;;
    daily)
        now=$(date +%s)
        last=$(stat -c %Y daily 2>/dev/null || echo 0)
        # A date in the future means that the clock was wrong.
        [ "$now" -lt "$last" ] || [ "$((now-last))" -ge 86400 ] || exit 0 ;;
    '') ;;
    *) exit 2 ;;
esac
touch daily
rm -f completed
before=$(readlink active)
code=0
timeout -k 5 880 active/fanout update --auto || code=1
if [ -f completed ] || [ "$before" != "$(readlink active)" ]; then
    rm -f misses
    exit "$code"
fi
echo x >>misses
if [ "$(wc -l <misses)" -ge 3 ]; then restore; fi
exit 1
