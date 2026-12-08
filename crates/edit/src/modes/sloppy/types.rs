//! Internal IR shared by the sloppy parser (`parse.rs`) and matcher/applier
//! (`apply.rs`). Port of the type declarations in
//! `packages/coding-agent/src/edit/sloppy.ts` (lines 27–520).
//!
//! Every offset in these types is a **byte** index into the UTF-8 text it
//! was computed against (the TypeScript source used UTF-16 indices; both are
//! internal and never surface to the model).

/// One `*** Edit File: path` target of a sloppy payload: a file plus its
/// compiled op stream (`«`/`»` lines).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SloppySection {
	pub path:     String,
	pub body:     String,
	/// Parse-time recoveries the result reports under `Warnings:`.
	pub warnings: Vec<String>,
}

/// One stray sloppy payload region located inside plain prose.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InlineSloppyRegion {
	/// UTF-16 offset of the opener line's first unit within the scanned text
	/// (JS slices with it).
	pub start:   usize,
	/// UTF-16 offset one past the last payload line (its newline included).
	pub end:     usize,
	/// Verbatim payload text, opener line through last structural line.
	pub payload: String,
}

/// Internal op-stream alphabet; the taught surface is the line-header format.
pub mod markers {
	pub const OPEN: &str = "«";
	pub const PUT: &str = "»";
	pub const SELECT_OPEN: &str = "⟪";
	pub const SELECT_CLOSE: &str = "⟫";
	pub const GAP: &str = "…";
	pub const SELECT_DIVIDER: &str = "│";
	pub const ADD: &str = "＋";
	pub const REMOVE: &str = "－";
}

/// Upper bound on candidates considered per operation.
pub const MAX_CANDIDATES: usize = 200;
/// Upper bound on candidate combinations explored for `all` ops.
pub const MAX_COMBINATIONS: usize = 20_000;
/// Leads parse failures so copy-ready payloads can extend to EOF.
pub const PARSE_FAILURE_NOTICE: &str =
	"No operations were applied — the payload did not parse; re-send the full corrected payload.";
/// Leads a file's rejected operations when other operations of the payload
/// applied, so the model re-sends only the rejected ones.
pub const PARTIAL_NOTICE: &str = "Rejected the operations below; the payload's other operations \
                                  were applied. Re-send only the rejected operations — the \
                                  applied ones are already in place.";

/// Replacement or insertion applied by the sloppy engine to a matched source
/// span.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OperationRewrite {
	Explicit {
		text: String,
	},
	/// Literal, LF-terminated lines inserted before the first or after the last
	/// matched source line; the match itself is kept.
	Insert {
		text: String,
		at:   Placement,
	},
	Inline {
		replacements: Vec<String>,
	},
	/// `*** Cut`: the matched lines are the block a later
	/// [`OperationRewrite::Paste`] moves. Plans no edit itself, so a move
	/// whose paste fails leaves the block in place.
	Cut,
	/// `*** Paste Before`/`*** Paste After`: remove the lines the source cut
	/// matches and insert them beside this operation's match, as one edit.
	Paste {
		/// Operation number of the source cut, including its selector.
		cut: usize,
		at:  Placement,
	},
}

/// Side of the matched lines an [`OperationRewrite::Insert`] or
/// [`OperationRewrite::Paste`] lands on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Placement {
	/// `*** Insert Before`: ahead of the first matched line.
	Before,
	/// `*** Insert After`: behind the last matched line.
	After,
}

impl Placement {
	/// Taught header naming this placement.
	pub const fn header(self) -> &'static str {
		match self {
			Self::Before => "*** Insert Before",
			Self::After => "*** Insert After",
		}
	}

	/// Taught header pasting a cut block at this placement.
	pub const fn paste_header(self) -> &'static str {
		match self {
			Self::Before => "*** Paste Before",
			Self::After => "*** Paste After",
		}
	}
}

/// One compiled `«` … `»` … operation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Operation {
	/// Structural operator: select the complete syntax block at this literal
	/// opener.
	pub block:               bool,
	pub pattern_text:        String,
	pub source_pattern_text: String,
	pub rewrite:             OperationRewrite,
	pub all:                 bool,
	/// Pattern-only op applied as a deletion; justified only when another op
	/// re-emits the block.
	pub assumed_deletion:    bool,
	/// Marker-less op read as desired text; a no-op means the assertion
	/// already holds.
	pub desired_state:       bool,
	/// Post-apply advisory for a formally invalid payload recovered at parse
	/// time.
	pub recovery_note:       Option<String>,
	/// Marker-line op whose MATCH found the file only after whitespace
	/// normalization.
	pub whitespace_matched:  bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PatternToken {
	Literal {
		text:       String,
		normalized: String,
	},
	Gap {
		capture_index: usize,
		line_bounded:  bool,
		/// Set for a `…` alone on its line between two lines: the gap elides
		/// the middle of a block quoted by its first and last line.
		block:         Option<BlockGap>,
	},
}

/// Authored indentation around a block-range `…` (first line, `…`, last
/// line), which tells the block's own closing line from a nested or
/// continued one such as `} else {`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BlockGap {
	/// Leading whitespace width of the line before the `…` line.
	pub opener_indent: usize,
	/// Leading whitespace width of the line after the `…` line.
	pub closer_indent: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiteralFallback {
	pub normalized:      String,
	pub selection_start: usize,
	pub selection_end:   usize,
	pub insertion:       bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SelectionPair {
	pub start:           usize,
	pub end:             usize,
	pub capture_indices: Vec<usize>,
	pub line_insertion:  bool,
	/// Old side is purely gap-captured (bare desired-text selection).
	pub gap_only:        bool,
}

/// Open-ended `…` edges of a `*** Find` body.
///
/// An edge gap spans no text inside the match: it is dropped from the token
/// stream (taking the newline that joined it to its neighbour with it), and a
/// `…` on the same edge of `*** Replace` re-emits it as nothing.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct EdgeGaps {
	pub leading:  bool,
	pub trailing: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedPattern {
	pub tokens:                   Vec<PatternToken>,
	pub edge_gaps:                EdgeGaps,
	pub selection_start:          usize,
	pub selection_end:            usize,
	pub insertion:                bool,
	pub line_insertion:           bool,
	pub selected_capture_indices: Vec<usize>,
	pub selection_ranges:         Vec<(usize, usize)>,
	pub selection_pairs:          Vec<SelectionPair>,
	pub literal_fallback:         Option<LiteralFallback>,
}

/// Whitespace/punctuation-normalized text with per-normalized-byte maps back
/// to source byte offsets (`starts[i]` = source start of normalized byte `i`,
/// `ends[i]` = source end).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NormalizedText {
	pub text:   String,
	pub starts: Vec<usize>,
	pub ends:   Vec<usize>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Occurrence {
	pub start:             usize,
	pub end:               usize,
	pub distance:          usize,
	pub punctuation_edits: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Candidate {
	pub start:           usize,
	pub end:             usize,
	pub match_start:     usize,
	pub match_end:       usize,
	pub captures:        Vec<String>,
	pub selection_spans: Vec<(usize, usize)>,
	pub tuple:           Vec<usize>,
	/// Located through the literal fallback: the pattern's `…` matched file
	/// text verbatim, so `*** Replace` ellipses are literal too.
	pub literal_gaps:    bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CandidateResult {
	pub candidates: Vec<Candidate>,
	pub overflow:   bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlannedEdit {
	pub start:            usize,
	pub end:              usize,
	pub replacement:      String,
	pub operation_number: usize,
}
