#!/bin/sh
# The fake harness, for a machine without Bun.
case "$1" in
  ok) echo done >out.txt; echo 'USAGE in=1000 cached=0 out=200' ;;
  *) echo 'HTTP 429 Too Many Requests' >&2; exit 1 ;;
esac
