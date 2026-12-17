#!/usr/bin/env bash
SUMMARY="D:/project/company/ec-clinical-dsh/evidence/arch-refactor-20261216/test-runs/SUMMARY.txt"
last=-1; stall=0
for i in $(seq 1 120); do
  if grep -q ALL_DONE "$SUMMARY" 2>/dev/null; then echo "WATCH: ALL_DONE seen iter=$i"; exit 0; fi
  n=$(grep -c . "$SUMMARY" 2>/dev/null || echo 0)
  if [ "$n" = "$last" ]; then stall=$((stall+1)); else stall=0; last="$n"; echo "WATCH iter=$i lines=$n"; fi
  if [ "$stall" -ge 20 ]; then echo "WATCH: STALL_600s lines=$n"; exit 2; fi
  sleep 30
done
echo "WATCH: TIMEOUT_3600s"
