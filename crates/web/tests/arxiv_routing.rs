//! Which site handler claims an arXiv URL: `/abs/` pages get the Atom API
//! summary, `/pdf/` links are left to the reader's PDF path.

use omp_web::sites::{Context, SITES};
use url::Url;

fn claimed_by(url: &str) -> Option<&'static str> {
	let url = Url::parse(url).unwrap();
	let context = Context::default();
	SITES
		.iter()
		.find(|site| (site.open)(&url, &context).is_some())
		.map(|site| site.name)
}

#[test]
fn pdf_links_reach_the_pdf_reader_instead_of_the_metadata_summary() {
	for url in [
		"https://arxiv.org/pdf/1706.03762",
		"https://arxiv.org/pdf/1706.03762v7",
		"https://arxiv.org/pdf/1706.03762.pdf",
	] {
		assert_eq!(claimed_by(url), None, "{url}");
	}
	assert_eq!(claimed_by("https://arxiv.org/abs/1706.03762"), Some("arxiv"));
}
