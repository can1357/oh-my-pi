//! Sloppy parser and matcher IR. Matching offsets are UTF-8 byte indices.

/// One file and its raw operation body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SloppySection {
	pub path: String,
	pub body: String,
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

/// Placeholder for elided text captured between literal fragments.
pub mod markers {
	pub const GAP: &str = "…";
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
}

/// Side of the matched lines on which to insert.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Placement {
	/// `@@:before`: ahead of the first matched line.
	Before,
	/// `@@:after`: behind the last matched line.
	After,
}

impl Placement {
	/// Taught header naming this placement.
	pub const fn header(self) -> &'static str {
		match self {
			Self::Before => "@@:before",
			Self::After => "@@:after",
		}
	}
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Operation {
	pub pattern_text: String,
	pub rewrite:      OperationRewrite,
	pub all:          bool,
	/// A replacement with no body rows removes whole matched lines and their
	/// newline.
	pub delete:       bool,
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

/// Open-ended `…` edges of a `@@:find` body.
///
/// An edge gap spans no text inside the match: it is dropped from the token
/// stream (taking the newline that joined it to its neighbour with it), and a
/// `…` on the same edge of `@@:rep` re-emits it as nothing.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct EdgeGaps {
	pub leading:  bool,
	pub trailing: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedPattern {
	pub tokens:           Vec<PatternToken>,
	pub edge_gaps:        EdgeGaps,
	pub literal_fallback: Option<String>,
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
	pub start:        usize,
	pub end:          usize,
	pub captures:     Vec<String>,
	pub tuple:        Vec<usize>,
	/// Located through the literal fallback: the pattern's `…` matched file
	/// text verbatim, so `@@:rep` ellipses are literal too.
	pub literal_gaps: bool,
	/// Located by the fuzzy tier: the file text differs from the Find's.
	pub fuzzy:        bool,
}

impl Candidate {
	pub const fn literal(start: usize, end: usize) -> Self {
		Self {
			start,
			end,
			captures: Vec::new(),
			tuple: Vec::new(),
			literal_gaps: false,
			fuzzy: false,
		}
	}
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
