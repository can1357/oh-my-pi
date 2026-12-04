# ZYS-13209: fork build verification record

Verification-only record for the oh-my-pi managed fork build that failed at
`release / Check the merged tree`. No source repair is part of this ticket; the
carried fixture fix already existed and the gates were re-verified after it.

## Failure

- Run: <https://github.com/zachbornheimer/oh-my-pi/actions/runs/47223675571>
  (earlier alert: <https://github.com/zachbornheimer/oh-my-pi/actions/runs/47221540612>)
- Error: `test/session/sql-session-storage.test.ts(72,9): error TS2741`
  (`Property 'transaction' is missing ... but required in type 'SqlSessionStorageClient'`).
- Assembled `HEAD_SHA` of the failed check: `364a09f110c866ddf3417736974b023c9f36a035`.
- Configuration branch `fork` at the failure: `c8e0ab8d110ceda13459ecf745571b61a9eb9685`.

## Cause and existing fix

The read-only `SqlSessionStorageClient` test double omitted `transaction`.
Commit `ea89954369e4bf3c5bca46001187c8e346ff733d` on
`fix/explicit-resume-lookup` adds a rejecting `transaction()` to that fixture
without weakening the interface, and is carried by the managed build.

## Green promotion

- Run: <https://github.com/zachbornheimer/oh-my-pi/actions/runs/47230264030>
  (every job success, including merged-tree check `144703395012`).
- Assembled head: `6be884d6f5a93fc88aea187ea8f4c6380ea179b3`
  on upstream base `ed5c9c16b8d81fe99878f239a98e174a8fc2613b`; 39 carried
  topics all `merged`.
- Promoted release: `build-20261204000124-ed5c9c1-6be884d`
  (<https://github.com/zachbornheimer/oh-my-pi/releases/tag/build-20261204000124-ed5c9c1-6be884d>),
  not a prerelease; its `fork-plan.json` matches the base and head above.
- Check log contains no `error TS` line, so TS2741 is absent from that assembly.

Earlier green promotion `build-20261203233906-9b5b470-dd5652f` (head
`dd5652ff1c80a7899e91bee200bb1e13a64b447e`) is superseded by the newer run;
both were fully green.

## Verification history

- Record PR #158 merged the first version of this note (squash merge
  `2318e7110b12ad563317e759cec75a9a1212ed57`); merging auto-deleted the head
  branch, so the relay branch is recreated at the reviewed head to keep it
  readable.
- A second review pass on the same evidence is recorded in the follow-up change;
  no release identity changed between passes.
