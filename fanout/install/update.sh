#!/bin/sh
set -eu
umask 077
cd "$HOME/.local/lib/agent-ops/app"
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
