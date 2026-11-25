#!/bin/sh
# Usage: seq.sh <base-url> <path> <n> [curl args...]: n sequential GETs, prints one line each.
base=$1; path=$2; n=$3; shift 3
i=1
while [ "$i" -le "$n" ]; do
  printf '%s ' "$i"
  curl -s -m 20 -w ' [http %{http_code} %{time_total}s]\n' "$@" "$base$path" | tr -d '\n' | cut -c1-260
  echo
  i=$((i+1))
done
