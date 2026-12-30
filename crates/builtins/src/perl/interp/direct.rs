//! Direct evaluation: hot statements and expressions as ordinary native calls.
//!
//! The async evaluator (`eval`, `stmt`, `vars`) can suspend at any node, so
//! Perl code may recurse further than the native stack reaches, but every node
//! it evaluates costs a coroutine. While the stack has room, nodes are
//! evaluated here instead. [`Interp::has_headroom`] is checked at every node:
//! once the stack runs low, that node and everything below it go to the async
//! evaluator, which continues on the heap.
//!
//! An operation without a direct form runs on the async evaluator one node at
//! a time ([`Interp::suspend`]); its operands come back here. Both evaluators
//! share the operations themselves, so they differ only in how they recurse.

use super::{
	calls::InvokeArgs,
	eval::{arithmetic, comparison_truth, compound_op, numeric_binary, plain_num, quote_op},
	stmt::{ForeachItems, Loop, Test, loop_exit, loop_flow, value_statement},
	vars::{Element, Slot, plain_lower_name, possible_match_aggregate, vivifiable},
	*,
};

/// Native stack the direct tier leaves free for what it calls: nested drivers,
/// synchronous callbacks and one direct node. Unoptimized frames are larger.
const RESERVE: usize = if cfg!(debug_assertions) { 1024 * 1024 } else { 768 * 1024 };

/// Makes new interpreters use the async evaluator only, as they do once the stack runs low.
#[cfg(test)]
pub(in crate::perl) static HEAP_ONLY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The lowest stack address at which the current thread may evaluate directly.
pub(super) fn stack_floor() -> usize {
	#[cfg(test)]
	if HEAP_ONLY.load(std::sync::atomic::Ordering::Relaxed) { return usize::MAX; }
	// Without known stack bounds, recursion always goes through the heap.
	crate::stack::low().map_or(usize::MAX, |low| low + RESERVE)
}

/// Whether an expression yields exactly one value in any context, so a list
/// can take it as a scalar.
fn yields_scalar(e: &Expr) -> bool {
	match &e.kind {
		ExprKind::Int(_) | ExprKind::UInt(_) | ExprKind::Float(_) | ExprKind::String(_)
		| ExprKind::Quote(QuoteKind::String, _) | ExprKind::Variable(Sigil::Scalar, _)
		| ExprKind::Select(_, Select::ArrayElement(_) | Select::HashElement(_), _)
		| ExprKind::Array(_) | ExprKind::Hash(_) => true,
		ExprKind::Unary(op, _) => !matches!(op, Unary::Reference | Unary::Plus),
		ExprKind::Binary(op, ..) => is_operator(*op),
		_ => false,
	}
}

/// Binary operators that evaluate both operands as scalars.
fn is_operator(op: Binary) -> bool {
	use Binary::*;
	matches!(op, Add | Sub | Mul | Div | Mod | Pow | Concat | Shl | Shr | BitAnd | BitOr | BitXor | StrAnd | StrOr | StrXor
		| Eq | Ne | Lt | Le | Gt | Ge | Cmp | StrEq | StrNe | StrLt | StrLe | StrGt | StrGe | StrCmp | Xor)
}

fn is_arithmetic(op: Binary) -> bool {
	matches!(op, Binary::Add | Binary::Sub | Binary::Mul | Binary::Div | Binary::Mod | Binary::Pow)
}

fn is_text_operator(op: Binary) -> bool {
	use Binary::*;
	matches!(op, Concat | StrEq | StrNe | StrLt | StrLe | StrGt | StrGe | StrCmp)
}

/// Binary operators on two numbers whose result needs no coercion, warning or callback.
#[inline]
fn number_binary(op: Binary, a: Num, b: Num, integer: bool) -> Option<Value> {
	use Binary::*;
	match op {
		Add | Sub | Mul | Div | Mod | Pow | Eq | Ne | Lt | Le | Gt | Ge | Cmp => numeric_binary(op, a, b, integer).ok(),
		BitAnd | BitOr | BitXor if let (Num::Int(a @ 0..), Num::Int(b @ 0..)) = (a, b) =>
			Some(Value::Int(match op { BitAnd => a & b, BitOr => a | b, _ => a ^ b })),
		_ => None,
	}
}

/// The result of a numeric comparison of two integers; `None` for any other operator.
#[inline(always)]
fn compare_ints(op: Binary, a: i64, b: i64) -> Option<bool> {
	Some(match op {
		Binary::Lt => a < b, Binary::Le => a <= b, Binary::Gt => a > b, Binary::Ge => a >= b,
		Binary::Eq => a == b, Binary::Ne => a != b,
		_ => return None,
	})
}

/// Exact integer arithmetic; `None` on overflow, for a negative or zero divisor and for any other operator.
#[inline(always)]
fn compute_ints(op: Binary, a: i64, b: i64) -> Option<i64> {
	match op {
		Binary::Add => a.checked_add(b), Binary::Sub => a.checked_sub(b), Binary::Mul => a.checked_mul(b),
		// Perl's modulus takes the sign of a positive right operand, as the Euclidean remainder does.
		Binary::Mod if b > 0 => Some(a.rem_euclid(b)),
		Binary::BitAnd if a >= 0 && b >= 0 => Some(a & b),
		_ => None,
	}
}

impl Interp<'_> {
	/// Whether the native stack has room for direct evaluation.
	#[inline(always)]
	pub(super) fn has_headroom(&self) -> bool {
		let here = 0u8;
		(&raw const here).addr() > self.stack_floor
	}

	/// Run the part of `e` that can warn, die or call Perl: at its location, and
	/// delivering an exception a callback left pending.
	#[inline]
	fn operation<T>(&mut self, e: &Expr, f: impl FnOnce(&mut Self) -> PResult<T>) -> PResult<T> {
		let saved = self.enter_location(&e.location);
		let result = f(self);
		self.leave_location(&e.location, saved);
		if let Some(flow) = self.take_pending() { Err(flow) } else { result }
	}

	/// Evaluate an expression in the given context.
	pub(super) fn direct(&mut self, e: &Expr, cx: Cx) -> PResult<Ret> {
		if !self.has_headroom() || self.pending.is_some() { return self.suspend(e, cx); }
		if let ExprKind::Call(call) = &e.kind { return self.direct_call(e, call, cx); }
		if cx != Cx::List || yields_scalar(e) { return self.direct_scalar(e, if cx == Cx::List { Cx::Scalar } else { cx }).map(Ret::One); }
		match &e.kind {
			ExprKind::Group(inner) | ExprKind::Unary(Unary::Plus, inner) => self.direct(inner, cx),
			ExprKind::List(_) | ExprKind::Variable(Sigil::Array, _) => {
				let mut values = Vec::new();
				self.direct_list(e, &mut values)?;
				Ok(Ret::Many(values))
			}
			ExprKind::Conditional(cond, yes, no) => {
				let branch = if self.direct_truth(cond)? { yes } else { no };
				self.direct(branch, cx)
			}
			ExprKind::Binary(op @ (Binary::And | Binary::Or | Binary::DefinedOr), a, b) => {
				let value = self.direct_scalar(a, Cx::Scalar)?;
				if self.short_circuit(*op, &value)? { self.direct(b, cx) } else { Ok(Ret::One(value)) }
			}
			ExprKind::Binary(Binary::Bind(negate), a, b) => self.operation(e, |this| rx::bind_expr(this, a, b, *negate, cx)),
			ExprKind::Regex(re) => self.operation(e, |this| rx::eval_regex(this, re, None, false, cx)),
			_ => self.suspend(e, cx),
		}
	}

	/// A plain integer read from a lexical, the topic or a literal. A miss has no side effects.
	#[inline(always)]
	fn int_leaf(&self, e: &Expr) -> Option<i64> {
		if let Some(cell) = self.register_scalar(e) { return cell.plain_int(); }
		match &e.kind {
			ExprKind::Int(n) if self.plain_literals() => Some(*n),
			ExprKind::Variable(Sigil::Scalar, name) if name.as_bytes() == b"_" && self.pad_slot_at(e, Sigil::Scalar, name).is_none() =>
				self.topics.last()?.plain_int(),
			_ => None,
		}
	}

	/// `int_leaf`, one exact integer operation on two of them, or an element of a lexical array they index.
	#[inline(always)]
	fn int_operand(&self, e: &Expr) -> Option<i64> {
		match &e.kind {
			ExprKind::Binary(..) | ExprKind::Select(..) => self.int_term(e),
			_ => self.int_leaf(e),
		}
	}

	#[inline(never)]
	fn int_term(&self, e: &Expr) -> Option<i64> {
		match &e.kind {
			ExprKind::Binary(op, a, b) if !self.active_hints.integer => compute_ints(*op, self.int_leaf(a)?, self.int_leaf(b)?),
			ExprKind::Select(base, Select::ArrayElement(false), key) => {
				let elems = self.register_array(base)?.elems();
				let index = match &key.kind {
					ExprKind::Binary(op, a, b) if !self.active_hints.integer => compute_ints(*op, self.int_leaf(a)?, self.int_leaf(b)?)?,
					_ => self.int_leaf(key)?,
				};
				elems.get(usize::try_from(index).ok()?)?.plain_int()
			}
			_ => None,
		}
	}

	/// The untied array a named lexical is bound to.
	#[inline(always)]
	fn register_array(&self, e: &Expr) -> Option<&Av> {
		let ExprKind::Variable(_, name) = &e.kind else { return None; };
		match self.pad_slot_at(e, Sigil::Array, name) { Some(Slot::Array(array)) if !array.is_tied() => Some(array), _ => None }
	}

	/// Assign to a plain lexical scalar, or append to one that holds a string.
	fn store_lexical(&mut self, e: &Expr, target: &Expr, rhs: &Expr, append: bool) -> PResult<Option<()>> {
		if self.register_scalar(target).is_none() || !self.has_headroom() || self.pending.is_some() { return Ok(None); }
		if append {
			let Some(cell) = self.register_scalar(target).filter(|cell| Self::appendable(cell)) else { return Ok(None); };
			let done = self.with_leaf_text(rhs, |piece| {
				let mut raw = cell.try_value_mut().ok()?;
				let Value::Str(text) = &mut *raw else { return None; };
				text.push(piece);
				Some(())
			});
			if let Some(Some(())) = done { cell.set_pos(None); return Ok(Some(())); }
		}
		let value = self.direct_operand(rhs)?;
		// Evaluating the right side may have rebound or tied the target.
		let Some(cell) = self.register_scalar(target) else { return self.finish_store(e, target, value, append).map(Some); };
		if append || cell.registered() || cell.has_read_magic() { return self.finish_store(e, target, value, append).map(Some); }
		value::track_cell(cell, &value);
		cell.set(value);
		cell.set_pos(None);
		Ok(Some(()))
	}

	fn finish_store(&mut self, e: &Expr, target: &Expr, value: Value, append: bool) -> PResult<()> {
		let cell = self.direct_cell(target)?;
		self.operation(e, |this| if append { this.append_value(&cell, value, Cx::Void) } else { this.assign_cell(&cell, value, Cx::Void) }).map(drop)
	}

	/// `$lexical[INDEX] = VALUE` on a plain array: extends or fills it without a temporary cell.
	fn store_element(&mut self, e: &Expr, target: &Expr, rhs: &Expr) -> PResult<bool> {
		let ExprKind::Select(base, Select::ArrayElement(false), key) = &target.kind else { return Ok(false); };
		if self.register_array(base).is_none() || !self.has_headroom() || self.pending.is_some() { return Ok(false); }
		let value = self.direct_operand(rhs)?;
		let index = self.direct_operand(key)?.to_i64();
		if let Some(array) = self.register_array(base) && Rc::weak_count(array) == 0 {
			let mut elems = array.elems_mut();
			if index == elems.len() as i64 { elems.push(new_sv(value)); return Ok(true); }
			if let Some(cell) = usize::try_from(index).ok().and_then(|index| elems.get(index))
				&& !Rc::ptr_eq(cell, &self.hole) && !cell.registered() && !cell.has_read_magic() {
				let cell = cell.clone();
				drop(elems);
				value::track_cell(&cell, &value);
				cell.set(value);
				cell.set_pos(None);
				return Ok(true);
			}
		}
		let Some(Slot::Array(array)) = (match &base.kind { ExprKind::Variable(_, name) => self.pad_slot_at(base, Sigil::Array, name).cloned(), _ => None })
			else { return self.operation(e, |this| Err(this.die_msg("Modification of a read-only value attempted"))); };
		self.operation(target, |this| match this.array_cell(&array, index, true)? {
			Some(cell) => this.assign_cell(&cell, value, Cx::Void),
			None => Err(this.die_msg("Modification of a read-only value attempted")),
		})?;
		Ok(true)
	}

	/// The value of a block a list operator runs once per element. A lone expression that binds nothing
	/// needs neither a scope nor a statement loop.
	pub(super) fn block_value(&mut self, block: &Block, cx: Cx) -> PResult<Ret> {
		if block.scope.body_free.get() && self.has_headroom()
			&& let [Stmt { label: None, location, kind: StmtKind::Expr(e) }] = block.stmts.as_slice() {
			self.statement_location(location);
			let saved_match = self.last_match.clone();
			let result = self.direct(e, cx);
			self.last_match = saved_match;
			return result;
		}
		self.run_block(block, cx)
	}

	/// Evaluate an expression for its effects only.
	#[inline]
	fn direct_void(&mut self, e: &Expr) -> PResult<()> {
		match &e.kind {
			ExprKind::Unary(op @ (Unary::PreInc | Unary::PreDec | Unary::PostInc | Unary::PostDec), operand) => {
				let step = if matches!(op, Unary::PreInc | Unary::PostInc) { 1 } else { -1 };
				if let Some(cell) = self.register_scalar(operand) && cell.update_int(|n| n.checked_add(step)) { return Ok(()); }
			}
			ExprKind::Binary(Binary::AssignOp(Compound::Add), left, right) => {
				if let Some(cell) = self.register_scalar(left) && let Some(b) = self.int_operand(right)
					&& cell.update_int(|a| a.checked_add(b)) { return Ok(()); }
			}
			ExprKind::Binary(Binary::AssignOp(Compound::Concat), left, right) =>
				if self.store_lexical(e, left, right, true)?.is_some() { return Ok(()); },
			ExprKind::Binary(Binary::Assign, left, right) => match &left.kind {
				ExprKind::Variable(Sigil::Scalar, _) => if self.store_lexical(e, left, right, false)?.is_some() { return Ok(()); },
				ExprKind::Select(..) => if self.store_element(e, left, right)? { return Ok(()); },
				_ => {}
			},
			_ => {}
		}
		self.direct_effect_of(e)
	}

	#[inline(never)]
	fn direct_effect_of(&mut self, e: &Expr) -> PResult<()> {
		if !self.has_headroom() || self.pending.is_some() { return self.suspend(e, Cx::Void).map(drop); }
		match &e.kind {
			ExprKind::Binary(Binary::AssignOp(compound), left, right) =>
				if self.compute_in_place(compound_op(*compound), left, right).is_some() { return Ok(()); },
			ExprKind::Binary(Binary::And, a, b) => return if self.direct_truth(a)? { self.direct_void(b) } else { Ok(()) },
			ExprKind::Binary(Binary::Or, a, b) => return if self.direct_truth(a)? { Ok(()) } else { self.direct_void(b) },
			ExprKind::Conditional(cond, yes, no) => return if self.direct_truth(cond)? { self.direct_void(yes) } else { self.direct_void(no) },
			ExprKind::Group(inner) => return self.direct_void(inner),
			ExprKind::Call(call) => return self.direct_call(e, call, Cx::Void).map(drop),
			_ => {}
		}
		self.direct_scalar(e, Cx::Void).map(drop)
	}

	/// Append the values of a list expression.
	fn direct_list(&mut self, e: &Expr, out: &mut Vec<Value>) -> PResult<()> {
		if self.has_headroom() && self.pending.is_none() {
			match &e.kind {
				ExprKind::List(items) => {
					out.reserve(items.len());
					for item in items { self.direct_list(item, out)?; }
					return Ok(());
				}
				ExprKind::Group(inner) | ExprKind::Unary(Unary::Plus, inner) => return self.direct_list(inner, out),
				ExprKind::Variable(Sigil::Array, _) => if let Some(array) = self.direct_array(e)? {
					let elems = array.elems();
					if !array.is_tied() && elems.iter().all(|sv| !sv.has_read_magic()) {
						out.extend(elems.iter().map(|sv| sv.get()));
						return Ok(());
					}
				}
				_ if yields_scalar(e) => {
					let value = self.direct_scalar(e, Cx::Scalar)?;
					out.push(value);
					return Ok(());
				}
				_ => {
					self.direct(e, Cx::List)?.append_to(out);
					return Ok(());
				}
			}
		}
		self.suspend(e, Cx::List)?.append_to(out);
		Ok(())
	}

	/// Evaluate an expression for one value; in void context it may be any value.
	pub(super) fn direct_scalar(&mut self, e: &Expr, cx: Cx) -> PResult<Value> {
		if !self.has_headroom() || self.pending.is_some() { return self.suspend(e, cx).map(Ret::scalar); }
		match &e.kind {
			ExprKind::Int(n) if self.plain_literals() => Ok(Value::Int(*n)),
			ExprKind::UInt(n) if self.plain_literals() => Ok(Value::UInt(*n)),
			ExprKind::Float(n) if self.plain_literals() => Ok(Value::Num(*n)),
			ExprKind::String(s) if self.plain_literals() => Ok(Value::Str(s.clone())),
			ExprKind::Variable(Sigil::Scalar, name) => self.scalar_variable(e, name),
			ExprKind::Variable(sigil @ (Sigil::Array | Sigil::LastIndex), name)
				if let Some(Slot::Array(array)) = self.pad_slot_at(e, *sigil, name) && !array.is_tied() => {
				let len = array.elems().len() as i64;
				Ok(Value::Int(if *sigil == Sigil::LastIndex { len - 1 } else { len }))
			}
			ExprKind::Group(inner) | ExprKind::Unary(Unary::Plus, inner) => self.direct_scalar(inner, cx),
			ExprKind::Conditional(cond, yes, no) => {
				let branch = if self.direct_truth(cond)? { yes } else { no };
				self.direct_scalar(branch, cx)
			}
			ExprKind::Binary(op, a, b) => match op {
				Binary::Assign => self.direct_assign(e, a, b, cx),
				Binary::AssignOp(compound) => self.direct_compound(e, *compound, a, b, cx),
				Binary::And | Binary::Or | Binary::DefinedOr => {
					let value = self.direct_scalar(a, Cx::Scalar)?;
					if self.short_circuit(*op, &value)? { self.direct_scalar(b, cx) } else { Ok(value) }
				}
				Binary::Bind(negate) => self.operation(e, |this| rx::bind_expr(this, a, b, *negate, cx)).map(Ret::scalar),
				op if is_operator(*op) => self.direct_binary(e, *op, a, b),
				_ => self.suspend(e, cx).map(Ret::scalar),
			},
			ExprKind::Unary(op @ (Unary::PreInc | Unary::PreDec | Unary::PostInc | Unary::PostDec), operand) => {
				if let Some(cell) = self.register_scalar(operand) && let Some(value) = Self::step_integer(*op, cell) { return Ok(value); }
				let cell = self.direct_cell(operand)?;
				if let Some(value) = Self::step_integer(*op, &cell) { return Ok(value); }
				self.operation(e, |this| this.step_cell(*op, &cell, cx))
			}
			ExprKind::Unary(Unary::Not, operand) => {
				let value = self.direct_scalar(operand, Cx::Scalar)?;
				if matches!(value, Value::Ref(_)) {
					return self.operation(e, |this| match this.overload_unary("!", &value)? {
						Some(value) => Ok(value),
						None => Ok(perl_bool(!this.truthy(&value)?)),
					});
				}
				Ok(perl_bool(!value.truthy()))
			}
			ExprKind::Select(base, Select::ArrayElement(arrow), key) => self.array_element(e, base, *arrow, key),
			ExprKind::Select(base, Select::HashElement(arrow), key) => {
				let Slot::Hash(hash) = self.direct_aggregate(e, base, Sigil::Hash, *arrow)? else { return Ok(Value::Undef); };
				match self.direct_hash_cell(e, &hash, key, false)? {
					Some(cell) => self.read_cell(e, &cell),
					None => Ok(Value::Undef),
				}
			}
			ExprKind::Quote(QuoteKind::String, parts) => self.direct_quote(e, parts, cx),
			ExprKind::Regex(re) => self.operation(e, |this| rx::eval_regex(this, re, None, false, cx)).map(Ret::scalar),
			ExprKind::Array(items) => {
				let mut values = Vec::new();
				self.direct_list(items, &mut values)?;
				Ok(Value::Ref(Ref::Array(new_av(values))))
			}
			ExprKind::Call(call) => self.direct_call(e, call, cx).map(Ret::scalar),
			_ => self.suspend(e, cx).map(Ret::scalar),
		}
	}

	/// Test an expression without materializing its value where possible.
	#[inline]
	pub(super) fn direct_truth(&mut self, e: &Expr) -> PResult<bool> {
		if let ExprKind::Binary(op, a, b) = &e.kind && let Some(x) = self.int_operand(a) && let Some(y) = self.int_operand(b) {
			if let Some(holds) = compare_ints(*op, x, y) { return Ok(holds); }
			if !self.active_hints.integer && let Some(n) = compute_ints(*op, x, y) { return Ok(n != 0); }
		}
		self.direct_truth_of(e)
	}

	#[inline(never)]
	fn direct_truth_of(&mut self, e: &Expr) -> PResult<bool> {
		use Binary::*;
		if self.has_headroom() && self.pending.is_none() {
			match &e.kind {
				ExprKind::Group(inner) => return self.direct_truth(inner),
				ExprKind::Variable(Sigil::Scalar, name) => {
					if let Some(Slot::Scalar(cell)) = self.pad_slot_at(e, Sigil::Scalar, name)
						&& let Some(value) = cell.plain_value() && !matches!(*value, Value::Ref(_)) { return Ok(value.truthy()); }
				}
				ExprKind::Binary(op @ (Eq | Ne | Lt | Le | Gt | Ge), a, b) => {
					let a_value = self.direct_operand(a)?;
					let b_value = self.direct_operand(b)?;
					if let (Some(x), Some(y)) = (plain_num(&a_value), plain_num(&b_value)) {
						let order = if self.active_hints.integer { Some(x.wrapping_iv().cmp(&y.wrapping_iv())) } else { ops::num_cmp(x, y) };
						return Ok(comparison_truth(*op, order));
					}
					let value = self.operation(e, |this| this.binary_pair_values(*op, a, a_value, b, b_value))?.scalar();
					return self.truthy(&value);
				}
				ExprKind::Binary(And, a, b) => return Ok(self.direct_truth(a)? && self.direct_truth(b)?),
				ExprKind::Binary(Or, a, b) => return Ok(self.direct_truth(a)? || self.direct_truth(b)?),
				_ => {}
			}
		}
		let value = self.direct_scalar(e, Cx::Scalar)?;
		self.truthy(&value)
	}

	/// `$lexical OP= number` on a plain number, whose operands have no side effects. `None` when it is anything else.
	#[inline]
	fn compute_in_place(&self, op: Binary, left: &Expr, right: &Expr) -> Option<Num> {
		let cell = self.register_scalar(left)?;
		if !is_arithmetic(op) || cell.readonly() { return None; }
		let b = self.plain_number_at(right, 1)?;
		let a = plain_num(&*cell.plain_value()?)?;
		let n = match (op, a, b) {
			(Binary::Add, Num::Int(a), Num::Int(b)) if let Some(n) = a.checked_add(b) => Num::Int(n),
			_ => arithmetic(op, a, b, self.active_hints.integer).ok()?,
		};
		cell.set_number(n);
		cell.set_pos(None);
		Some(n)
	}

	/// An operand that is most often an integer already at hand.
	#[inline]
	fn direct_operand(&mut self, e: &Expr) -> PResult<Value> {
		match self.int_leaf(e) {
			Some(n) => Ok(Value::Int(n)),
			None => self.direct_scalar(e, Cx::Scalar),
		}
	}

	#[inline]
	fn read_cell(&mut self, e: &Expr, cell: &Sv) -> PResult<Value> {
		if !cell.has_read_magic() { return Ok(cell.get()); }
		self.operation(e, |this| this.read_sv(cell))
	}

	#[inline]
	fn scalar_variable(&mut self, e: &Expr, name: &str) -> PResult<Value> {
		match self.pad_slot_at(e, Sigil::Scalar, name) {
			Some(Slot::Scalar(cell)) if !cell.has_read_magic() => return Ok(cell.get()),
			None if name == "_" => if let Some(cell) = self.topics.last() && !cell.has_read_magic() { return Ok(cell.get()); },
			_ => {}
		}
		self.package_scalar(e, name)
	}

	/// A scalar that is not a plain lexical: a package or special variable, or a tied one.
	#[inline(never)]
	fn package_scalar(&mut self, e: &Expr, name: &str) -> PResult<Value> {
		self.operation(e, |this| {
			if this.pad_slot_at(e, Sigil::Scalar, name).is_none() && name != "_" && let Some(value) = this.magic_scalar(name) { return Ok(value); }
			match this.variable_slot_at(e, Sigil::Scalar, name)? {
				Slot::Scalar(cell) => this.read_sv(&cell),
				_ => Ok(Value::Undef),
			}
		})
	}

	fn direct_binary(&mut self, e: &Expr, op: Binary, left: &Expr, right: &Expr) -> PResult<Value> {
		if is_text_operator(op) { return self.direct_text(e, op, left, right); }
		if !self.active_hints.integer && let Some(x) = self.int_leaf(left) && let Some(y) = self.int_leaf(right) {
			if let Some(n) = compute_ints(op, x, y) { return Ok(Value::Int(n)); }
			if let Some(holds) = compare_ints(op, x, y) { return Ok(perl_bool(holds)); }
		}
		let a = self.direct_operand(left)?;
		let b = self.direct_operand(right)?;
		if let (Some(x), Some(y)) = (plain_num(&a), plain_num(&b))
			&& let Some(value) = number_binary(op, x, y, self.active_hints.integer) { return Ok(value); }
		self.operation(e, |this| this.binary_pair_values(op, left, a, right, b)).map(Ret::scalar)
	}

	/// String comparison and concatenation, reading literals and lexicals in place.
	fn direct_text(&mut self, e: &Expr, op: Binary, left: &Expr, right: &Expr) -> PResult<Value> {
		if let Some(Some(value)) = self.with_leaf_text(left, |a| self.with_leaf_text(right, |b| self.text_binary(op, a, b))) { return Ok(value); }
		let mut a = self.direct_scalar(left, Cx::Scalar)?;
		if let Value::Str(text) = &mut a {
			if op == Binary::Concat { if self.with_leaf_text(right, |b| text.push(b)).is_some() { return Ok(a); } }
			else if let Some(value) = self.with_leaf_text(right, |b| self.text_binary(op, text, b)) { return Ok(value); }
		}
		let b = self.direct_scalar(right, Cx::Scalar)?;
		if op == Binary::Concat && let Value::Str(text) = &mut a && matches!(b, Value::Str(_) | Value::Int(_)) {
			text.push_value(&b);
			return Ok(a);
		}
		if let (Value::Str(x), Value::Str(y)) = (&a, &b) { return Ok(self.text_binary(op, x, y)); }
		self.operation(e, |this| this.binary_pair_values(op, left, a, right, b)).map(Ret::scalar)
	}

	fn direct_quote(&mut self, e: &Expr, parts: &[QuotePart], cx: Cx) -> PResult<Value> {
		// One allocation for the literals and typical short operands.
		let mut capacity = 0;
		for part in parts {
			capacity += match part { QuotePart::Literal(s) => s.bytes.len(), QuotePart::Expr(_, false) => 12, _ => return self.suspend(e, cx).map(Ret::scalar) };
		}
		let mut out = PStr::new(Vec::with_capacity(capacity), false);
		for part in parts {
			let operand = match part {
				QuotePart::Literal(s) => { out.push(s); continue; }
				QuotePart::Expr(operand, _) => operand,
				_ => continue,
			};
			if self.with_leaf_text(operand, |s| out.push(s)).is_some() { continue; }
			let value = self.direct_scalar(operand, Cx::Scalar)?;
			if matches!(value, Value::Str(_) | Value::Int(_)) { out.push_value(&value); continue; }
			let text = self.operation(e, |this| this.interpolation_value(operand, value, quote_op(parts)))?;
			out.push(&text);
		}
		Ok(Value::Str(out))
	}

	fn direct_assign(&mut self, e: &Expr, lhs: &Expr, rhs: &Expr, cx: Cx) -> PResult<Value> {
		if !Self::list_target(lhs) {
			let target = ungroup(lhs);
			match &target.kind {
				ExprKind::Variable(Sigil::Scalar, _) | ExprKind::Deref(Sigil::Scalar, _)
				| ExprKind::Select(_, Select::ArrayElement(_) | Select::HashElement(_), _) => {
					let value = self.direct_scalar(rhs, Cx::Scalar)?;
					let cell = self.direct_cell(target)?;
					return self.operation(e, |this| this.assign_cell(&cell, value, cx));
				}
				ExprKind::Declare(DeclKind::My, None, inner, attrs) if attrs.is_empty() && matches!(inner.kind, ExprKind::Variable(Sigil::Scalar, _)) => {
					let value = self.direct_scalar(rhs, Cx::Scalar)?;
					let result = if cx == Cx::Void { Value::Undef } else { value.clone() };
					self.operation(e, |this| this.assign_my_scalar(inner, value))?;
					return Ok(result);
				}
				_ => {}
			}
		} else if let ExprKind::Declare(DeclKind::My, None, inner, attrs) = &lhs.kind && attrs.is_empty()
			&& let Some(len) = self.fresh_array_declarations(inner, rhs) {
			return Ok(Value::Int(len as i64));
		}
		self.suspend(e, cx).map(Ret::scalar)
	}

	fn direct_compound(&mut self, e: &Expr, compound: Compound, left: &Expr, right: &Expr, cx: Cx) -> PResult<Value> {
		let op = compound_op(compound);
		if let Some(n) = self.compute_in_place(op, left, right) { return Ok(if cx == Cx::Void { Value::Undef } else { n.into_value() }); }
		if matches!(&ungroup(left).kind, ExprKind::Call(_)) { return self.suspend(e, cx).map(Ret::scalar); }
		let cell = self.direct_cell(left)?;
		if op == Binary::Concat && Self::appendable(&cell) {
			if let Some(value) = self.append_leaf(&cell, right, cx) { return Ok(value); }
			let rhs = self.direct_scalar(right, Cx::Scalar)?;
			return self.operation(e, |this| this.append_value(&cell, rhs, cx));
		}
		let old = self.read_cell(e, &cell)?;
		if !self.short_circuit(op, &old)? { return Ok(old); }
		let rhs = self.direct_operand(right)?;
		if is_arithmetic(op)
			&& let (Some(a), Some(b)) = (plain_num(&old), plain_num(&rhs))
			&& cell.plain_value().is_some() && !cell.readonly()
			&& let Ok(n) = arithmetic(op, a, b, self.active_hints.integer) {
			cell.set_number(n);
			cell.set_pos(None);
			return Ok(if cx == Cx::Void { Value::Undef } else { n.into_value() });
		}
		self.operation(e, |this| {
			let value = this.combine_compound(op, &cell, old, rhs, cx != Cx::Void)?;
			// The operator's value is its target: a tied target is FETCHed again when that value is used.
			if cx != Cx::Void && this.scalar_tie(&cell).is_some() { return this.read_sv(&cell); }
			Ok(value)
		})
	}

	/// The array or hash a subscript selects from, autovivifying intermediate references.
	fn direct_aggregate(&mut self, e: &Expr, base: &Expr, sigil: Sigil, arrow: bool) -> PResult<Slot> {
		if !arrow {
			match &ungroup(base).kind {
				ExprKind::Variable(_, name) if !possible_match_aggregate(name) => return self.variable_slot_at(ungroup(base), sigil, name),
				ExprKind::Variable(..) => {
					return self.operation(e, |this| {
						// SAFETY: interpreter recursion awaits one child directly to completion; it never selects, cancels, or polls those futures independently.
						let slot = unsafe { crate::deep::run(this.select_aggregate(base, sigil, false, true)) }?;
						Ok(slot.unwrap_or(Slot::Scalar(this.hole.clone())))
					});
				}
				ExprKind::Deref(_, source) => return self.direct_deref(e, sigil, source),
				_ => {}
			}
		}
		self.direct_deref(e, sigil, base)
	}

	/// The slot a reference-valued expression denotes, autovivifying an undefined container.
	fn direct_deref(&mut self, e: &Expr, sigil: Sigil, source: &Expr) -> PResult<Slot> {
		let source = ungroup(source);
		if vivifiable(source) {
			let cell = self.direct_cell(source)?;
			if let Some(value) = cell.plain_value() && let Some(slot) = self.plain_referent(sigil, &value) { return Ok(slot); }
			return self.operation(e, |this| {
				let value = this.read_sv(&cell)?;
				this.referent(sigil, value, Some(cell), true)
			});
		}
		let value = self.direct_scalar(source, Cx::Scalar)?;
		if let Some(slot) = self.plain_referent(sigil, &value) { return Ok(slot); }
		self.operation(e, |this| this.referent(sigil, value, None, true))
	}

	/// The referent of a reference that no dereference overload can intercept.
	#[inline]
	fn plain_referent(&self, sigil: Sigil, value: &Value) -> Option<Slot> {
		let overloads = !self.overloads.is_empty();
		match (sigil, value) {
			(Sigil::Array, Value::Ref(Ref::Array(a))) if !overloads || a.blessed.borrow().is_none() => Some(Slot::Array(a.clone())),
			(Sigil::Hash, Value::Ref(Ref::Hash(h))) if !overloads || h.blessed.borrow().is_none() => Some(Slot::Hash(h.clone())),
			(Sigil::Scalar, Value::Ref(Ref::Scalar(s))) if !overloads || !s.is_blessed() => Some(Slot::Scalar(s.clone())),
			_ => None,
		}
	}

	fn array_element(&mut self, e: &Expr, base: &Expr, arrow: bool, key: &Expr) -> PResult<Value> {
		// A named lexical array cannot be rebound while its subscript is evaluated: index it in place.
		if !arrow && let ExprKind::Variable(_, name) = &base.kind && let Some(Slot::Array(_)) = self.pad_slot_at(base, Sigil::Array, name) {
			let index = self.direct_operand(key)?.to_i64();
			if let Some(Slot::Array(array)) = self.pad_slot_at(base, Sigil::Array, name) && !array.is_tied() {
				let elems = array.elems();
				let index = if index < 0 { index.saturating_add(elems.len() as i64) } else { index };
				let cell = match usize::try_from(index).ok().and_then(|index| elems.get(index)) {
					Some(cell) if !Rc::ptr_eq(cell, &self.hole) => cell,
					_ => return Ok(Value::Undef),
				};
				if !cell.has_read_magic() { return Ok(cell.get()); }
				let cell = cell.clone();
				drop(elems);
				return self.operation(e, |this| this.read_sv(&cell));
			}
			let Some(Slot::Array(array)) = self.pad_slot_at(base, Sigil::Array, name).cloned() else { return Ok(Value::Undef); };
			return self.element_value(e, &array, index);
		}
		let slot = self.direct_aggregate(e, base, Sigil::Array, arrow)?;
		let index = self.direct_operand(key)?.to_i64();
		let Slot::Array(array) = slot else { return Ok(Value::Undef); };
		self.element_value(e, &array, index)
	}

	fn element_value(&mut self, e: &Expr, array: &Av, index: i64) -> PResult<Value> {
		self.operation(e, |this| match this.array_cell(array, index, false)? {
			Some(cell) => this.read_sv(&cell),
			None => Ok(Value::Undef),
		})
	}

	fn direct_hash_cell(&mut self, e: &Expr, hash: &Hv, key: &Expr, create: bool) -> PResult<Option<Sv>> {
		if let Some(cell) = self.stored_key_cell(hash, key, create)? { return Ok(cell); }
		if matches!(&ungroup(key).kind, ExprKind::List(_)) {
			let key = self.direct_key(key)?;
			return self.operation(e, |this| this.hash_cell(hash, key, create));
		}
		let value = self.direct_operand(key)?;
		self.operation(e, |this| this.value_key_cell(hash, value, create))
	}

	/// A hash key; a comma list joins with `$;`.
	fn direct_key(&mut self, key: &Expr) -> PResult<HKey> {
		if !matches!(&ungroup(key).kind, ExprKind::List(_)) {
			let value = self.direct_scalar(key, Cx::Scalar)?;
			return self.operation(key, |this| this.stringify_owned(value)).map(HKey::from_pstr);
		}
		let mut values = Vec::new();
		self.direct_list(key, &mut values)?;
		self.operation(key, |this| {
			let separator = this.subscript_sep();
			let mut joined = PStr::default();
			for (i, value) in values.iter().enumerate() {
				if i != 0 { joined.push(&separator); }
				joined.push(&this.stringify(value)?);
			}
			Ok(HKey::from_pstr(joined))
		})
	}

	/// The place an element subscript names, without creating it.
	fn direct_element(&mut self, e: &Expr, base: &Expr, select: Select, key: &Expr) -> PResult<Option<Element>> {
		match select {
			Select::ArrayElement(arrow) => {
				let slot = self.direct_aggregate(e, base, Sigil::Array, arrow)?;
				let index = self.direct_operand(key)?.to_i64();
				Ok(if let Slot::Array(array) = slot { Some(Element::Array(array, index)) } else { None })
			}
			Select::HashElement(arrow) => {
				let slot = self.direct_aggregate(e, base, Sigil::Hash, arrow)?;
				let key = self.direct_key(key)?;
				Ok(if let Slot::Hash(hash) = slot { Some(Element::Hash(hash, key)) } else { None })
			}
			_ => Ok(None),
		}
	}

	/// Evaluate an addressable scalar, autovivifying intermediate references as needed.
	pub(super) fn direct_cell(&mut self, e: &Expr) -> PResult<Sv> {
		let e = ungroup(e);
		if !self.has_headroom() || self.pending.is_some() { return self.suspend_cell(e); }
		match &e.kind {
			ExprKind::Variable(Sigil::Scalar, name) => match self.pad_slot_at(e, Sigil::Scalar, name) {
				Some(Slot::Scalar(cell)) => return Ok(cell.clone()),
				None if name.as_ref() == "_" || plain_lower_name(name) =>
					if let Slot::Scalar(cell) = self.variable_slot_at(e, Sigil::Scalar, name)? { return Ok(cell); },
				_ => {}
			},
			ExprKind::Select(base, Select::ArrayElement(arrow), key) => {
				let slot = self.direct_aggregate(e, base, Sigil::Array, *arrow)?;
				let index = self.direct_operand(key)?.to_i64();
				if let Slot::Array(array) = slot && let Some(cell) = self.operation(e, |this| this.array_cell(&array, index, true))? { return Ok(cell); }
				return self.operation(e, |this| Err(this.die_msg("Modification of a read-only value attempted")));
			}
			ExprKind::Select(base, Select::HashElement(arrow), key) => {
				let slot = self.direct_aggregate(e, base, Sigil::Hash, *arrow)?;
				if let Slot::Hash(hash) = slot && let Some(cell) = self.direct_hash_cell(e, &hash, key, true)? { return Ok(cell); }
				return self.operation(e, |this| Err(this.die_msg("Modification of a read-only value attempted")));
			}
			ExprKind::Deref(Sigil::Scalar, source) => if let Slot::Scalar(cell) = self.direct_deref(e, Sigil::Scalar, source)? { return Ok(cell); },
			_ => {}
		}
		self.suspend_cell(e)
	}

	/// A named or dereferenced array. `None`, with nothing evaluated, for any other expression.
	pub(super) fn direct_array(&mut self, e: &Expr) -> PResult<Option<Av>> {
		if !self.has_headroom() || self.pending.is_some() { return Ok(None); }
		let slot = match &e.kind {
			ExprKind::Variable(Sigil::Array, name) if !possible_match_aggregate(name) => self.variable_slot_at(e, Sigil::Array, name)?,
			ExprKind::Deref(Sigil::Array, source) => self.direct_deref(e, Sigil::Array, source)?,
			_ => return Ok(None),
		};
		Ok(if let Slot::Array(array) = slot { Some(array) } else { None })
	}

	/// A named or dereferenced hash. `None`, with nothing evaluated, for any other expression.
	pub(super) fn direct_hash(&mut self, e: &Expr) -> PResult<Option<Hv>> {
		if !self.has_headroom() || self.pending.is_some() { return Ok(None); }
		let slot = match &e.kind {
			ExprKind::Variable(Sigil::Hash, name) if !possible_match_aggregate(name) => self.variable_slot_at(e, Sigil::Hash, name)?,
			ExprKind::Deref(Sigil::Hash, source) => self.direct_deref(e, Sigil::Hash, source)?,
			_ => return Ok(None),
		};
		Ok(if let Slot::Hash(hash) = slot { Some(hash) } else { None })
	}

	/// Append the aliases of a list expression (foreach, map, grep and `@_`).
	pub(super) fn direct_aliases(&mut self, e: &Expr, out: &mut Vec<Sv>) -> PResult<()> {
		let e = ungroup(e);
		if let Some(cell) = self.plain_alias(e) { out.push(cell); return Ok(()); }
		if self.has_headroom() && self.pending.is_none() {
			match &e.kind {
				ExprKind::List(items) => {
					out.reserve(items.len());
					for item in items { self.direct_aliases(item, out)?; }
					return Ok(());
				}
				ExprKind::String(_) | ExprKind::UInt(_) | ExprKind::Float(_) => {
					let value = self.direct_scalar(e, Cx::Scalar)?;
					let cell = self.readonly_alias(value);
					out.push(cell);
					return Ok(());
				}
				ExprKind::Quote(QuoteKind::String, _) | ExprKind::Array(_) => {
					let value = self.direct_scalar(e, Cx::Scalar)?;
					out.push(new_sv(value));
					return Ok(());
				}
				ExprKind::Binary(op, ..) if is_operator(*op) => {
					let value = self.direct_scalar(e, Cx::Scalar)?;
					out.push(new_sv(value));
					return Ok(());
				}
				ExprKind::Variable(Sigil::Array, _) | ExprKind::Deref(Sigil::Array, _) => if let Some(array) = self.direct_array(e)? {
					if array.is_tied() {
						// SAFETY: interpreter recursion awaits one child directly to completion; it never selects, cancels, or polls those futures independently.
						out.extend(self.operation(e, |this| unsafe { crate::deep::run(this.eval_array_aliases(&array, true)) })?);
					} else { out.extend(self.array_aliases(&array)); }
					return Ok(());
				},
				ExprKind::Select(base, select @ (Select::ArrayElement(_) | Select::HashElement(_)), key) => {
					let element = self.direct_element(e, base, *select, key)?;
					let cell = self.operation(e, |this| this.element_alias(element))?;
					out.push(cell);
					return Ok(());
				}
				_ => {}
			}
		}
		out.extend(self.suspend_aliases(e)?);
		Ok(())
	}

	fn direct_args(&mut self, call: &Call, inherit: bool, proto: Option<&PStr>) -> PResult<InvokeArgs> {
		if call.slot.is_some() || proto.is_some() {
			// SAFETY: interpreter recursion awaits one child directly to completion; it never selects, cancels, or polls those futures independently.
			return unsafe { crate::deep::run(self.call_args(call, inherit, proto)) };
		}
		let Some(args) = &call.args else {
			return Ok(if inherit { self.inherited_args() } else { InvokeArgs::Prepared(self.argument_array()) });
		};
		let array = self.argument_array();
		// No RefCell borrow crosses an argument callback.
		let mut cells = array.replace_elems(Vec::new());
		self.direct_aliases(args, &mut cells)?;
		array.replace_elems(cells);
		Ok(InvokeArgs::Prepared(array))
	}

	fn direct_call(&mut self, e: &Expr, call: &Call, cx: Cx) -> PResult<Ret> {
		if !self.has_headroom() || self.pending.is_some() { return self.suspend(e, cx); }
		match &call.target {
			CallTarget::Builtin(b, origin) if self.builtin_uses_core(*b, *origin) => self.direct_builtin(e, *b, call, cx),
			CallTarget::Named(name, amp) => {
				let args = self.direct_args(call, *amp, call.prototype.as_ref())?;
				self.operation(e, |this| match this.named_code_at(e, name) {
					Some(cv) => this.call_direct(cv, args, cx),
					// SAFETY: interpreter recursion awaits one child directly to completion; it never selects, cancels, or polls those futures independently.
					None => unsafe { crate::deep::run(this.call_undefined(name, args, cx)) },
				})
			}
			CallTarget::Code(code, amp) => {
				let value = self.direct_scalar(code, Cx::Scalar)?;
				let cv = self.operation(e, |this| {
					let value = this.overload_deref(Sigil::Code, value)?;
					match this.code_value(&value, true)? { Some(cv) => Ok(cv), None => Err(this.die_msg("Not a CODE reference")) }
				})?;
				let args = self.direct_args(call, *amp, None)?;
				self.operation(e, |this| this.call_direct(cv, args, cx))
			}
			CallTarget::Method(object, Method::Name(name)) => {
				let invocant = match &ungroup(object).kind {
					ExprKind::Bareword(class) => new_sv(Value::str(class.strip_suffix("::").unwrap_or(class))),
					ExprKind::Variable(Sigil::Scalar, variable) if let Some(Slot::Scalar(cell)) = self.pad_slot_at(ungroup(object), Sigil::Scalar, variable) => cell.clone(),
					ExprKind::Variable(Sigil::Scalar, _) | ExprKind::Deref(Sigil::Scalar, _)
					| ExprKind::Select(_, Select::ArrayElement(_) | Select::HashElement(_), _) =>
						self.eval_match_cell(object)?.unwrap_or_else(|| new_sv(Value::Undef)),
					_ => new_sv(self.direct_scalar(object, Cx::Scalar)?),
				};
				let mut args = vec![invocant];
				if let Some(list) = &call.args { self.direct_aliases(list, &mut args)?; }
				self.operation(e, |this| this.invoke_method(name, args, cx)).map(|ret| ret.in_context(cx))
			}
			_ => self.suspend(e, cx),
		}
	}

	fn direct_builtin(&mut self, e: &Expr, b: Builtin, call: &Call, cx: Cx) -> PResult<Ret> {
		use Builtin as B;
		let operand = call.args.as_deref();
		match b {
			B::Return => {
				let Some(&(context, false)) = self.eval_contexts.last() else { return self.suspend(e, cx); };
				let empty = |e: &&Expr| matches!(&ungroup(e).kind, ExprKind::List(items) if items.is_empty());
				let result = match operand.filter(|e| !empty(e)) {
					Some(value) => self.direct(value, context)?,
					None => Ret::no_value(context),
				};
				Err(Flow::Return(result))
			}
			B::Next | B::Last | B::Redo => {
				let label = match operand.map(|e| &e.kind) {
					None => None,
					Some(ExprKind::String(label)) => Some(Rc::from(label.to_string_lossy().as_ref())),
					Some(_) => return self.suspend(e, cx),
				};
				Err(match b { B::Next => Flow::Next(label), B::Last => Flow::Last(label), _ => Flow::Redo(label) })
			}
			B::Defined if let Some(operand) = operand.map(ungroup) && matches!(&operand.kind, ExprKind::Variable(Sigil::Scalar, _)
				| ExprKind::Select(_, Select::ArrayElement(_) | Select::HashElement(_), _)) =>
				Ok(Ret::One(perl_bool(!self.direct_scalar(operand, Cx::Scalar)?.is_undef()))),
			B::Exists if let Some(operand) = operand.map(ungroup)
				&& let ExprKind::Select(base, select @ (Select::ArrayElement(_) | Select::HashElement(_)), key) = &operand.kind => {
				let element = self.direct_element(operand, base, *select, key)?;
				self.operation(e, |this| this.element_exists(element)).map(|yes| Ret::One(perl_bool(yes)))
			}
			B::Scalar if let Some(operand) = operand => self.direct_scalar(operand, Cx::Scalar).map(Ret::One),
			B::Map | B::Grep => self.operation(e, |this| this.transform(b == B::Grep, call, cx)).map(|ret| ret.in_context(cx)),
			B::Sort => self.operation(e, |this| this.sort_values(call, cx)).map(|ret| ret.in_context(cx)),
			b if Self::evaluated_here(b) => self.suspend(e, cx),
			_ => {
				self.enter_depth()?;
				let result = self.operation(e, |this| func::call(this, b, call, cx)).map(|ret| ret.in_context(cx));
				self.depth -= 1;
				result
			}
		}
	}

	/// Run a block for its effects only.
	fn direct_effects(&mut self, block: &Block) -> PResult<()> {
		for stmt in &block.stmts {
			self.statement_location(&stmt.location);
			self.poll()?;
			match self.direct_effect(stmt) {
				Ok(()) => {}
				Err(Flow::Goto(GotoTarget::Label(label))) => {
					// SAFETY: interpreter recursion awaits one child directly to completion; it never selects, cancels, or polls those futures independently.
					let (at, value) = unsafe { crate::deep::run(self.resume_label(block, label, Cx::Void)) }?;
					return self.direct_statements(block, Cx::Void, at + usize::from(value.is_some()), Ret::no_value(Cx::Void)).map(drop);
				}
				Err(flow) => return Err(flow),
			}
		}
		Ok(())
	}

	#[inline]
	fn direct_effect(&mut self, stmt: &Stmt) -> PResult<()> {
		let result = match &stmt.kind {
			StmtKind::Expr(e) => self.direct_void(e),
			_ => self.direct_statement_inner(stmt, Cx::Void).map(drop),
		};
		self.commit_declarations();
		result
	}

	/// Run `block` from statement `ix`, with `result` as its value so far.
	pub(super) fn direct_statements(&mut self, block: &Block, cx: Cx, mut ix: usize, mut result: Ret) -> PResult<Ret> {
		let last = value_statement(block, cx);
		while let Some(stmt) = block.stmts.get(ix) {
			self.statement_location(&stmt.location);
			self.poll()?;
			match self.direct_statement(stmt, if Some(ix) == last { cx } else { Cx::Void }) {
				Ok(ret) => {
					if Some(ix) == last { result = ret; }
					ix += 1;
				}
				Err(Flow::Goto(GotoTarget::Label(label))) => {
					// SAFETY: interpreter recursion awaits one child directly to completion; it never selects, cancels, or polls those futures independently.
					let (at, value) = unsafe { crate::deep::run(self.resume_label(block, label, cx)) }?;
					ix = at;
					if let Some(value) = value { result = value; ix += 1; }
				}
				Err(flow) => return Err(flow),
			}
		}
		Ok(result)
	}

	pub(super) fn direct_statement(&mut self, stmt: &Stmt, cx: Cx) -> PResult<Ret> {
		let result = self.direct_statement_inner(stmt, cx);
		self.commit_declarations();
		result
	}

	fn direct_statement_inner(&mut self, stmt: &Stmt, cx: Cx) -> PResult<Ret> {
		let label = stmt.label.as_deref();
		if self.has_headroom() {
			match &stmt.kind {
				StmtKind::Empty => return Ok(Ret::no_value(cx)),
				StmtKind::Expr(e) => return self.direct(e, cx),
				StmtKind::Block(body, cont) => return self.nested_sync(|this| this.scoped(|this| {
					Ok(match this.direct_iteration(body, cont.as_ref(), label, cx)? { Loop::Value(value) => value, _ => Ret::no_value(cx) })
				})),
				StmtKind::If(branches, otherwise) => {
					let free = branches.iter().all(|(.., body)| body.scope.head_free.get());
					return self.nested_sync(|this| this.scope_unless(free, |this| this.direct_if(branches, otherwise.as_ref(), cx)));
				}
				StmtKind::While(cond, until, body, cont) if cx == Cx::Void => return self.nested_sync(|this| this.scoped(|this| {
					let free = body.scope.head_free.get() && body.scope.body_free.get();
					let test = Test::of(ungroup(cond), true);
					while this.scope_unless(free, |this| {
						this.poll()?;
						let holds = this.direct_test(cond, test)? != *until;
						this.commit_declarations();
						if holds { this.direct_pass(body, cont.as_ref(), label) } else { Ok(false) }
					})? {}
					Ok(Ret::no_value(cx))
				})),
				StmtKind::For(init, cond, step, body, cont) if cx == Cx::Void => return self.nested_sync(|this| this.scoped(|this| {
					if let Some(init) = init { this.direct_void(init)?; this.commit_declarations(); }
					let free = body.scope.body_free.get();
					let cond = cond.as_ref().map(|cond| (cond, Test::of(ungroup(cond), false)));
					loop {
						this.poll()?;
						if let Some((cond, test)) = cond {
							let holds = this.direct_test(cond, test)?;
							this.commit_declarations();
							if !holds { break; }
						}
						if !this.scope_unless(free, |this| this.direct_pass(body, cont.as_ref(), label))? { break; }
						if let Some(step) = step { this.direct_void(step)?; this.commit_declarations(); }
					}
					Ok(Ret::no_value(cx))
				})),
				StmtKind::Foreach(var, list, body, cont) if cx == Cx::Void => {
					let register = self.foreach_register(var.as_ref());
					if var.is_none() || register.is_some() {
						return self.nested_sync(|this| this.scoped(|this| {
							let mut items = this.direct_items(list)?;
							this.commit_declarations();
							let free = body.scope.body_free.get();
							if let Some(register) = register && free {
								// The variable can live in the loop's own scope, whose binding holds the previous element.
								while let Some(alias) = items.next_item(1) {
									this.rebind(register, alias);
									if !this.direct_pass(body, cont.as_ref(), label)? { break; }
								}
								return Ok(Ret::no_value(cx));
							}
							for alias in items {
								let more = this.scope_unless(free, |this| match register {
									Some(register) => {
										this.put_resolved_pad(register, Slot::Scalar(alias));
										this.direct_pass(body, cont.as_ref(), label)
									}
									None => this.with_topic(alias, |this| this.direct_pass(body, cont.as_ref(), label)),
								})?;
								if !more { break; }
							}
							Ok(Ret::no_value(cx))
						}));
					}
				}
				StmtKind::Modifier(inner, modifier, e) => if let Some(result) = self.direct_modifier(inner, *modifier, e, cx, label) { return result; },
				_ => {}
			}
		}
		// SAFETY: interpreter recursion awaits one child directly to completion; it never selects, cancels, or polls those futures independently.
		unsafe { crate::deep::run(self.deferred_statement(stmt, cx)) }
	}

	fn direct_if(&mut self, branches: &[(Expr, bool, Block)], otherwise: Option<&Block>, cx: Cx) -> PResult<Ret> {
		let mut last = Value::Undef;
		for (cond, negate, body) in branches {
			let holds = if cx == Cx::Void { self.direct_truth(cond)? } else {
				last = self.direct_scalar(cond, Cx::Scalar)?;
				self.truthy(&last)?
			};
			self.commit_declarations();
			if holds != *negate { return self.direct_block(body, cx); }
		}
		// `if (C) {...}` is `C && do {...}`: with no branch taken, its value is the last condition's.
		match otherwise {
			Some(body) => self.direct_block(body, cx),
			None if cx == Cx::Void => Ok(Ret::no_value(cx)),
			None => Ok(Ret::One(last)),
		}
	}

	/// One iteration of a loop run for its effects; whether to go on looping.
	fn direct_pass(&mut self, body: &Block, cont: Option<&Block>, label: Option<&str>) -> PResult<bool> {
		loop {
			// Each statement polls before it runs.
			if body.stmts.is_empty() { self.poll()?; }
			let mark = cont.map(|_| self.locals_mark());
			let result = self.direct_effects(body);
			if let Some(mark) = mark { self.unwind_locals(mark); }
			if let Err(flow) = result {
				match loop_exit::<()>(flow, label)? { Loop::Last => return Ok(false), Loop::Redo => continue, _ => {} }
			}
			if let Some(cont) = cont && let Err(flow) = self.direct_block(cont, Cx::Void) {
				match loop_exit::<()>(flow, label)? { Loop::Last => return Ok(false), Loop::Redo => continue, _ => {} }
			}
			return Ok(true);
		}
	}

	/// Run `f` in a scope of its own, unless validation proved that it binds nothing.
	#[inline]
	fn scope_unless<T>(&mut self, free: bool, f: impl FnOnce(&mut Self) -> PResult<T>) -> PResult<T> {
		if free { f(self) } else { self.scope_slots(f) }
	}

	/// A brace-delimited block with its own scope.
	#[inline]
	fn direct_block(&mut self, block: &Block, cx: Cx) -> PResult<Ret> {
		let saved_match = self.last_match.clone();
		let result = self.scope_unless(block.scope.body_free.get(), |this| if cx == Cx::Void {
			this.direct_effects(block).map(|()| Ret::no_value(cx))
		} else { this.direct_statements(block, cx, 0, Ret::no_value(cx)) });
		self.last_match = saved_match;
		result
	}

	/// `None`, with nothing evaluated, for the modifiers only the async evaluator implements.
	fn direct_modifier(&mut self, stmt: &Stmt, modifier: Modifier, e: &Expr, cx: Cx, label: Option<&str>) -> Option<PResult<Ret>> {
		match modifier {
			Modifier::If | Modifier::Unless if cx == Cx::Void => Some(match self.direct_test(e, Test::of(ungroup(e), false)) {
				Ok(holds) if holds != (modifier == Modifier::Unless) => self.direct_effect(stmt).map(|()| Ret::no_value(cx)),
				Ok(_) => Ok(Ret::no_value(cx)),
				Err(flow) => Err(flow),
			}),
			Modifier::For if cx == Cx::Void => Some(self.direct_items(e).and_then(|items| {
				// The loop restores the match variables, but has no lexical scope of its own.
				let saved_match = self.last_match.clone();
				let result = self.direct_postfix_loop(items, stmt, label);
				self.last_match = saved_match;
				result.map(|()| Ret::no_value(cx))
			})),
			Modifier::While | Modifier::Until if cx == Cx::Void => Some((|| {
				let mut first = matches!(&stmt.kind, StmtKind::Expr(Expr { kind: ExprKind::Block(_, false), .. }));
				let test = Test::of(ungroup(e), true);
				loop {
					self.poll()?;
					if !std::mem::take(&mut first) && self.direct_test(e, test)? == (modifier == Modifier::Until) { break; }
					if !self.direct_repeat(stmt, label)? { break; }
				}
				Ok(Ret::no_value(cx))
			})()),
			_ => None,
		}
	}

	fn direct_postfix_loop(&mut self, items: ForeachItems, stmt: &Stmt, label: Option<&str>) -> PResult<()> {
		for alias in items {
			if !self.with_topic(alias, |this| this.direct_repeat(stmt, label))? { break; }
		}
		Ok(())
	}

	/// Run the statement a postfix loop repeats, again for each `redo`; whether to go on looping.
	fn direct_repeat(&mut self, stmt: &Stmt, label: Option<&str>) -> PResult<bool> {
		loop {
			self.poll()?;
			let Err(flow) = self.direct_effect(stmt) else { return Ok(true); };
			match loop_exit::<()>(flow, label)? { Loop::Redo => {} step => return Ok(!matches!(step, Loop::Last)) }
		}
	}

	fn direct_test(&mut self, e: &Expr, test: Test) -> PResult<bool> {
		match test {
			Test::Truth => self.direct_truth(e),
			Test::Defined => Ok(!self.direct_scalar(e, Cx::Scalar)?.is_undef()),
			Test::Topic => {
				let value = self.direct_scalar(e, Cx::Scalar)?;
				self.assign_topic(value)
			}
		}
	}

	/// The elements a foreach visits: aliases of the list, or fresh counters for a numeric range.
	fn direct_items(&mut self, list: &Expr) -> PResult<ForeachItems> {
		let mut e = ungroup(list);
		if let ExprKind::List(items) = &e.kind && let [only] = items.as_slice() { e = ungroup(only); }
		if let ExprKind::Binary(Binary::Range(_), from, to) = &e.kind {
			let start = self.direct_scalar(from, Cx::Scalar)?;
			let end = self.direct_scalar(to, Cx::Scalar)?;
			return self.operation(e, |this| this.range_items(&start, &end));
		}
		let mut cells = Vec::new();
		self.direct_aliases(list, &mut cells)?;
		Ok(ForeachItems::Aliases(cells.into_iter()))
	}

	fn direct_iteration(&mut self, body: &Block, cont: Option<&Block>, label: Option<&str>, cx: Cx) -> PResult<Loop<Ret>> {
		loop {
			self.poll()?;
			let mark = cont.map(|_| self.locals_mark());
			let result = self.direct_statements(body, cx, 0, Ret::no_value(cx));
			if let Some(mark) = mark { self.unwind_locals(mark); }
			let value = match loop_flow(result, label)? {
				Loop::Value(value) => value,
				Loop::Next => Ret::no_value(cx),
				Loop::Last => return Ok(Loop::Last),
				Loop::Redo => continue,
			};
			if let Some(cont) = cont {
				match loop_flow(self.direct_block(cont, Cx::Void), label)? {
					Loop::Last => return Ok(Loop::Last), Loop::Redo => continue, _ => {}
				}
			}
			return Ok(Loop::Value(value));
		}
	}
}
