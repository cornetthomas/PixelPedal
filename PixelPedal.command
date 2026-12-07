#!/bin/zsh
# Double-click to start PixelPedal: runs the server and opens Chrome once it answers.
cd "${0:A:h}"
( until curl -sf -o /dev/null http://localhost:8000/api/state; do sleep 0.3; done
  open -a "Google Chrome" http://localhost:8000 ) &
opener=$!
python3 server.py 8000
kill $opener 2>/dev/null
echo "Press any key to close this window."; read -k1
