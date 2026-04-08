# SignBridge — libs/ directory
#
# Place MediaPipe WASM bundles here if you prefer offline/bundled mode
# instead of the CDN approach used in bridge.js.
#
# Required files for bundled MediaPipe Hands:
#   libs/mediapipe/hands.js
#   libs/mediapipe/hands_solution_wasm.js
#   libs/mediapipe/hands_solution_wasm.wasm
#   libs/mediapipe/hands_solution_simd_wasm.js
#   libs/mediapipe/hands_solution_simd_wasm.wasm
#
# Download with npm:
#   npm install @mediapipe/hands
#   then copy node_modules/@mediapipe/hands/* → libs/mediapipe/
#
# Then update bridge.js locateFile() to:
#   return chrome.runtime.getURL(`libs/mediapipe/${file}`);
#
# Note: This adds ~8MB to the extension package.
