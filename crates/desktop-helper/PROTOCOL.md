# omp desktop helper protocol v1

Transport: UTF-8 newline-delimited JSON over the helper's stdin/stdout. One JSON
object per line. Maximum line length: 64 MiB. stderr is diagnostics only.

Every message has `v: 1` and `op`.

## Handshake

Helper writes first:

```json
{"v":1,"op":"hello","helperVersion":"19.8.11","protocol":1}
```

Client rejects a missing/mismatched `protocol` or `helperVersion`.

## Requests

```json
{"v":1,"id":1,"session":1,"op":"request","method":"capture","payload":["desktop",null]}
```

- `id`: client-unique u64.
- `session`: helper session id returned by `sessionCreate`.
- `method`: the exact N-API `DesktopSession` method name (`capture`,
  `captureRegion`, `observe`, `click`, `typeText`, `axSnapshot`, `axPerform`,
  `acquireControl`, `releaseControl`, ...).
- `payload`: positional arguments in N-API order and shape.

`sessionCreate` and `sessionClose` are requests too:

```json
{"v":1,"id":1,"op":"request","method":"sessionCreate","payload":[{"display":null,"escapeStopKey":"k","agentId":"a","agentCursor":true}]}
```

`sessionCreate` returns:

```json
{"sessionId":1,"capabilities":{...},"screenState":{"screenLocked":false,"displayAsleep":false},"controlState":{"active":false},"escapeStops":0}
```

## Responses

```json
{"v":1,"id":1,"op":"response","ok":true,"payload":null}
{"v":1,"id":1,"op":"response","ok":false,"error":{"code":"Unsupported","message":"..."}}
```

`payload` is exactly the value the corresponding N-API method returns.

Screenshot exception: `capture`, `captureRegion`, and `observe` return their
normal object with `data` replaced by `dataPath`, a Windows path to the encoded
image. The client reads that file and deletes it. `observe` carries
`dataPath` inside its `capture` member.

## Control messages

These are handled immediately, never behind a request:

```json
{"v":1,"op":"control","session":1,"kind":"cancel","payload":{"epoch":7}}
{"v":1,"op":"control","session":1,"kind":"setDeadline","payload":{"remainingMs":30000}}
{"v":1,"op":"control","kind":"heartbeat","payload":{"seq":4}}
{"v":1,"op":"control","kind":"escapeForget","payload":{"key":"k","epoch":2}}
{"v":1,"op":"control","kind":"shutdown"}
```

`cancel` cancels all requests with sequence <= `epoch` and cancels in-flight
work. `setDeadline` maps to `CancellationSource::set_deadline`. `escapeForget`
clears the helper's keyed Escape count for the new epoch.

## Notifications

```json
{"v":1,"op":"notify","kind":"escapeStop","session":1,"seq":9,"payload":{"key":"k","count":3,"epoch":0}}
{"v":1,"op":"notify","kind":"screenState","session":1,"seq":10,"payload":{"screenLocked":false,"displayAsleep":false}}
{"v":1,"op":"notify","kind":"controlState","session":1,"seq":11,"payload":{"active":false}}
{"v":1,"op":"notify","kind":"capabilities","session":1,"seq":12,"payload":{...}}
```

Clients keep the latest payload per kind and return it from synchronous getters.
A notification with a lower `seq` or `epoch` than the cache is ignored.

## Lifecycle

- Helper exits on stdin EOF and on `shutdown`.
- Helper is a Windows process in WSL use; the Linux side kills the interop child
  on deadline expiry.
- One helper process serves one omp computer worker. Cross-process input
  ownership remains the Windows named mutex.
