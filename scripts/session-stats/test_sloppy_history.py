import unittest

from analyze import _classify_edit_args


class SloppyHistoryTests(unittest.TestCase):
    def test_metrics_keep_raw_rows_out_of_verb_counts(self):
        rows = [
            "@@:begin",
            '@@:open "a b.ts"',
            "@@:find",
            "*** Edit File: literal.ts",
            "*** ReplaceN",
            " @@:before",
            r"\@@:rep",
            "@@:repn",
            "new",
            "@@:open b.ts",
            "@@:find",
            "anchor",
            "@@:after",
            "\u2028@@:find\u2028@@:before",
            "*** End Patch",
        ]
        args = {"input": "\r\n".join(rows)}
        self.assertEqual(_classify_edit_args("edit", args), ("sloppy", ["ReplaceN", "Insert After"], []))

    def test_historical_rows_do_not_switch_to_colon_mid_payload(self):
        args = {"input": "*** Edit File: a.ts\n*** Find\n@@:open literal.ts\n@@:repn\n*** Replace\nnew"}
        self.assertEqual(_classify_edit_args("edit", args), ("sloppy", ["Replace"], []))
