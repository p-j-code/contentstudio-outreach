# Third-party notices

## Code included in this repository

| Package | Version | Licence | Files |
|---|---|---|---|
| [Preact](https://github.com/preactjs/preact) | 10.29.8 | MIT, [text](public/ops/vendor/LICENSE-preact.txt) | `public/ops/vendor/` |
| [HTM](https://github.com/developit/htm) | 3.1.1 | Apache-2.0, [text](public/ops/vendor/LICENSE-htm.txt) | `public/ops/vendor/` |

## Packages installed by npm

These are not included here. npm downloads them, and each package contains its own licence.

| Package | Licence |
|---|---|
| @anthropic-ai/sdk, axios, bullmq, date-fns, date-fns-tz, express, ioredis, mongoose, parse5, pino, pino-pretty, resend, svix, telegraf, zod | MIT |
| @google/generative-ai, googleapis, openai | Apache-2.0 |
| dotenv | BSD-2-Clause |
| yaml | ISC |
| Development only: @eslint/js, @types/express, @types/node, eslint, mongodb-memory-server, tsx, typescript-eslint | MIT |
| Development only: typescript | Apache-2.0 |

`mongodb-memory-server` downloads a MongoDB server for the tests. MongoDB publishes it under the Server Side Public License (SSPL). It is not part of this repository.

## Services

The code can call Anthropic, Google, OpenAI, Resend, Meta, Telegram, Exotel, Vapi, ElevenLabs, Razorpay and Google Calendar. Their names belong to their owners, and this project is not connected with or endorsed by them. Your use of each service follows its own terms.
