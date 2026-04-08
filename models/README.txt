# Place your trained TFLite ASL model here as `asl_model.tflite`
#
# The model should accept input shape [1, 63] float32
# (21 MediaPipe hand landmarks × 3 coordinates each = 63 floats)
# and output shape [1, 29] softmax probabilities
# (26 ASL letters + SPACE + DEL + NOTHING).
#
# Recommended source:
#   - Kaggle ASL Alphabet dataset + MediaPipe landmark extractor
#   - Or: ISLR (Isolated Sign Language Recognition) starter models
#
# SignBridge currently uses its built-in geometric classifier (classifier.js)
# which requires no model file. This folder is reserved for future TF.js/
# TFLite integration to improve accuracy beyond the ~80% baseline.
