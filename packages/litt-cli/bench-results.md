# Existing-model benchmark (2026-12-11T05:27:58.044Z)

| model | cold wall | cold TTFT | cold load | warm TTFT | tok/s (warm) | processor/context | VRAM used | accuracy | tool call |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| litt-hermes-fast:4k | 5657 ms | ? ms | 3173 ms | ? ms | 41.8 | litt-hermes-fast:4k a33a7a22daa8 1.5 GB 100% GPU 4096 llamacpp 4 minutes from now | 2075 MiB | 1/3 | yes (run_terminal_command) |
| litt-coder:8k | 4699 ms | 4000 ms | 3894 ms | 35 ms | 43.3 | litt-coder:8k 3bdfdcce38ca 1.3 GB 100% GPU 8192 llamacpp 4 minutes from now | 1840 MiB | 3/3 | no |
| litt-coder:16k | 3949 ms | 3271 ms | 3177 ms | 35 ms | 43.4 | litt-coder:16k be3a8b0ee73f 1.3 GB 100% GPU 16384 llamacpp 4 minutes from now | 1896 MiB | 3/3 | no |
| litt-builder:8k | 11020 ms | 7498 ms | 6628 ms | 93 ms | 12.4 | litt-builder:8k 6879a1b77262 3.6 GB 57%/43% CPU/GPU 8192 llamacpp 4 minutes from now | 2096 MiB | 3/3 | yes (run_terminal_command) |
| litt-opencode:8k | 8960 ms | 5048 ms | 4203 ms | 121 ms | 9.7 | litt-opencode:8k f681b69c949e 3.6 GB 57%/43% CPU/GPU 8192 llamacpp 4 minutes from now | 2096 MiB | 3/3 | yes (run_terminal_command) |

## Raw
```json
[
  {
    "model": "litt-hermes-fast:4k",
    "cold": {
      "wallMs": 5657,
      "firstTokenMs": null,
      "loadMs": 3173,
      "promptTokens": 30,
      "evalTokens": 96,
      "evalMs": 2315,
      "tokPerSec": 41.5
    },
    "warm": {
      "wallMs": 2338,
      "firstTokenMs": null,
      "loadMs": 6,
      "promptTokens": 30,
      "evalTokens": 96,
      "evalMs": 2297,
      "tokPerSec": 41.8
    },
    "ps": "litt-hermes-fast:4k a33a7a22daa8 1.5 GB 100% GPU 4096 llamacpp 4 minutes from now",
    "psWarm": "litt-hermes-fast:4k a33a7a22daa8 1.5 GB 100% GPU 4096 llamacpp 4 minutes from now",
    "vramBeforeMb": 583,
    "vramAfterMb": 2075,
    "accuracy": [
      {
        "name": "arithmetic",
        "ok": false
      },
      {
        "name": "instruction",
        "ok": false
      },
      {
        "name": "structure",
        "ok": true
      }
    ],
    "tool": {
      "called": true,
      "name": "run_terminal_command",
      "args": {
        "command": "pwd"
      }
    }
  },
  {
    "model": "litt-coder:8k",
    "cold": {
      "wallMs": 4699,
      "firstTokenMs": 4000,
      "loadMs": 3894,
      "promptTokens": 49,
      "evalTokens": 29,
      "evalMs": 700,
      "tokPerSec": 41.4
    },
    "warm": {
      "wallMs": 705,
      "firstTokenMs": 35,
      "loadMs": 6,
      "promptTokens": 49,
      "evalTokens": 29,
      "evalMs": 670,
      "tokPerSec": 43.3
    },
    "ps": "litt-coder:8k 3bdfdcce38ca 1.3 GB 100% GPU 8192 llamacpp 4 minutes from now",
    "psWarm": "litt-coder:8k 3bdfdcce38ca 1.3 GB 100% GPU 8192 llamacpp 4 minutes from now",
    "vramBeforeMb": 2078,
    "vramAfterMb": 1840,
    "accuracy": [
      {
        "name": "arithmetic",
        "ok": true
      },
      {
        "name": "instruction",
        "ok": true
      },
      {
        "name": "structure",
        "ok": true
      }
    ],
    "tool": {
      "called": false,
      "name": null,
      "args": null
    }
  },
  {
    "model": "litt-coder:16k",
    "cold": {
      "wallMs": 3949,
      "firstTokenMs": 3271,
      "loadMs": 3177,
      "promptTokens": 49,
      "evalTokens": 29,
      "evalMs": 678,
      "tokPerSec": 42.8
    },
    "warm": {
      "wallMs": 703,
      "firstTokenMs": 35,
      "loadMs": 6,
      "promptTokens": 49,
      "evalTokens": 29,
      "evalMs": 668,
      "tokPerSec": 43.4
    },
    "ps": "litt-coder:16k be3a8b0ee73f 1.3 GB 100% GPU 16384 llamacpp 4 minutes from now",
    "psWarm": "litt-coder:16k be3a8b0ee73f 1.3 GB 100% GPU 16384 llamacpp 4 minutes from now",
    "vramBeforeMb": 1840,
    "vramAfterMb": 1896,
    "accuracy": [
      {
        "name": "arithmetic",
        "ok": true
      },
      {
        "name": "instruction",
        "ok": true
      },
      {
        "name": "structure",
        "ok": true
      }
    ],
    "tool": {
      "called": false,
      "name": null,
      "args": null
    }
  },
  {
    "model": "litt-builder:8k",
    "cold": {
      "wallMs": 11020,
      "firstTokenMs": 7498,
      "loadMs": 6628,
      "promptTokens": 28,
      "evalTokens": 39,
      "evalMs": 3523,
      "tokPerSec": 11.1
    },
    "warm": {
      "wallMs": 2835,
      "firstTokenMs": 93,
      "loadMs": 5,
      "promptTokens": 28,
      "evalTokens": 34,
      "evalMs": 2741,
      "tokPerSec": 12.4
    },
    "ps": "litt-builder:8k 6879a1b77262 3.6 GB 57%/43% CPU/GPU 8192 llamacpp 4 minutes from now",
    "psWarm": "litt-builder:8k 6879a1b77262 3.6 GB 57%/43% CPU/GPU 8192 llamacpp 4 minutes from now",
    "vramBeforeMb": 1896,
    "vramAfterMb": 2096,
    "accuracy": [
      {
        "name": "arithmetic",
        "ok": true
      },
      {
        "name": "instruction",
        "ok": true
      },
      {
        "name": "structure",
        "ok": true
      }
    ],
    "tool": {
      "called": true,
      "name": "run_terminal_command",
      "args": {
        "command": "pwd"
      }
    }
  },
  {
    "model": "litt-opencode:8k",
    "cold": {
      "wallMs": 8960,
      "firstTokenMs": 5048,
      "loadMs": 4203,
      "promptTokens": 28,
      "evalTokens": 39,
      "evalMs": 3912,
      "tokPerSec": 10
    },
    "warm": {
      "wallMs": 3631,
      "firstTokenMs": 121,
      "loadMs": 6,
      "promptTokens": 28,
      "evalTokens": 34,
      "evalMs": 3510,
      "tokPerSec": 9.7
    },
    "ps": "litt-opencode:8k f681b69c949e 3.6 GB 57%/43% CPU/GPU 8192 llamacpp 4 minutes from now",
    "psWarm": "litt-opencode:8k f681b69c949e 3.6 GB 57%/43% CPU/GPU 8192 llamacpp 4 minutes from now",
    "vramBeforeMb": 2100,
    "vramAfterMb": 2096,
    "accuracy": [
      {
        "name": "arithmetic",
        "ok": true
      },
      {
        "name": "instruction",
        "ok": true
      },
      {
        "name": "structure",
        "ok": true
      }
    ],
    "tool": {
      "called": true,
      "name": "run_terminal_command",
      "args": {
        "command": "pwd"
      }
    }
  }
]
```
