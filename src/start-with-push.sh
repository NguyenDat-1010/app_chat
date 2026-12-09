#!/bin/bash

node src/app.js &
api_pid=$!

node src/pushWorker.js &
worker_pid=$!

cleanup() {
  kill -TERM "$api_pid" "$worker_pid" 2>/dev/null
  wait "$api_pid" "$worker_pid" 2>/dev/null
}

trap cleanup EXIT
trap 'exit 0' TERM INT

wait -n "$api_pid" "$worker_pid"