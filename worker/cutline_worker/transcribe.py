"""Chunked faster-whisper transcription with word timestamps. Owned by Track C (worker media).

Import faster_whisper inside functions only, never at module import time, so tests and
the api never load the model.
"""
