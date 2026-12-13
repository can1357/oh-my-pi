# Fixed, non-executing PowerShell syntax analyzer bootstrap.
# Reads the candidate source from stdin as data and writes one JSON document.

$ErrorActionPreference = "Stop"
try { [Console]::InputEncoding = [System.Text.Encoding]::UTF8 } catch {}
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

$MaxInvocationCount = 256
$MaxDynamicConstructCount = 256
$MaxLiteralChars = 4096
$MaxExtentChars = 2048

$script:RawTextTruncated = $false
$script:LiteralTruncated = $false

$script:ExpressionKinds = @{
	ArrayExpressionAst = "array-expression"
	ArrayLiteralAst = "array-literal"
	BinaryExpressionAst = "binary-expression"
	CommandParameterAst = "parameter"
	ConstantExpressionAst = "constant"
	ConvertExpressionAst = "type-conversion"
	ExpandableStringExpressionAst = "expandable-string"
	HashtableAst = "hashtable"
	IndexExpressionAst = "index-expression"
	InvokeMemberExpressionAst = "method-invocation"
	MemberExpressionAst = "member-access"
	ParenExpressionAst = "parenthesized-expression"
	ScriptBlockExpressionAst = "scriptblock"
	StringConstantExpressionAst = "string"
	SubExpressionAst = "subexpression"
	TypeExpressionAst = "type-literal"
	UnaryExpressionAst = "unary-expression"
	VariableExpressionAst = "variable"
}

$script:NestedContextKinds = @{
	ArrayExpressionAst = "array-expression"
	ArrayLiteralAst = "array-literal"
	ConfigurationStatementAst = "configuration"
	DataStatementAst = "data-statement"
	DoUntilStatementAst = "do-until"
	DoWhileStatementAst = "do-while"
	ForEachStatementAst = "foreach"
	ForStatementAst = "for"
	FunctionDefinitionAst = "function"
	FunctionMemberAst = "class-method"
	IfStatementAst = "if"
	ParenExpressionAst = "parenthesized-expression"
	ScriptBlockExpressionAst = "scriptblock"
	SubExpressionAst = "subexpression"
	SwitchStatementAst = "switch"
	TrapStatementAst = "trap"
	TryStatementAst = "try"
	TypeDefinitionAst = "type-definition"
	WhileStatementAst = "while"
	WorkflowDefinitionAst = "workflow"
}

$script:DynamicConstructKinds = @{
	ArrayExpressionAst = "array-expression"
	ArrayLiteralAst = "array-literal"
	AssignmentStatementAst = "assignment"
	AttributeAst = "attribute"
	BinaryExpressionAst = "binary-expression"
	BreakStatementAst = "break-statement"
	ConfigurationStatementAst = "configuration"
	ContinueStatementAst = "continue-statement"
	ConvertExpressionAst = "type-conversion"
	DataStatementAst = "data-statement"
	DoUntilStatementAst = "do-until"
	DoWhileStatementAst = "do-while"
	ExitStatementAst = "exit-statement"
	ExpandableStringExpressionAst = "expandable-string"
	ForEachStatementAst = "foreach"
	ForStatementAst = "for"
	FunctionDefinitionAst = "function"
	FunctionMemberAst = "class-method"
	HashtableAst = "hashtable"
	IfStatementAst = "if"
	IndexExpressionAst = "index-expression"
	InvokeMemberExpressionAst = "method-invocation"
	MemberExpressionAst = "member-access"
	ParamBlockAst = "param-block"
	ParenExpressionAst = "parenthesized-expression"
	PropertyMemberAst = "class-property"
	ReturnStatementAst = "return-statement"
	ScriptBlockExpressionAst = "scriptblock"
	SubExpressionAst = "subexpression"
	SwitchStatementAst = "switch"
	TernaryExpressionAst = "ternary-expression"
	ThrowStatementAst = "throw-statement"
	TrapStatementAst = "trap"
	TryStatementAst = "try"
	TypeDefinitionAst = "type-definition"
	TypeExpressionAst = "type-literal"
	UnaryExpressionAst = "unary-expression"
	UsingExpressionAst = "using-expression"
	UsingStatementAst = "using-statement"
	VariableExpressionAst = "variable"
	WhileStatementAst = "while"
	WorkflowDefinitionAst = "workflow"
}

$script:ControlFlowTypeNames = @{
	BreakStatementAst = $true
	ContinueStatementAst = $true
	DoUntilStatementAst = $true
	DoWhileStatementAst = $true
	ExitStatementAst = $true
	ForEachStatementAst = $true
	ForStatementAst = $true
	IfStatementAst = $true
	ReturnStatementAst = $true
	SwitchStatementAst = $true
	ThrowStatementAst = $true
	TrapStatementAst = $true
	TryStatementAst = $true
	WhileStatementAst = $true
}

function Get-BoundedText {
	param(
		[AllowNull()] [string]$Text,
		[int]$Limit
	)
	if ($null -eq $Text) { $Text = "" }
	$truncated = $false
	if ($Text.Length -gt $Limit) {
		$Text = $Text.Substring(0, $Limit)
		$truncated = $true
	}
	[pscustomobject]@{ text = $Text; truncated = $truncated }
}

function Add-SourceProperties {
	param(
		[pscustomobject]$Target,
		$Extent,
		[int]$Limit
	)
	$bounded = Get-BoundedText -Text ([string]$Extent.Text) -Limit $Limit
	if ($bounded.Truncated) { $script:RawTextTruncated = $true }
	$Target | Add-Member -NotePropertyName raw -NotePropertyValue $bounded.Text
	$Target | Add-Member -NotePropertyName rawTruncated -NotePropertyValue ([bool]$bounded.Truncated)
	$Target | Add-Member -NotePropertyName startLine -NotePropertyValue ([int]$Extent.StartLineNumber)
	$Target | Add-Member -NotePropertyName startColumn -NotePropertyValue ([int]$Extent.StartColumnNumber)
	$Target | Add-Member -NotePropertyName endLine -NotePropertyValue ([int]$Extent.EndLineNumber)
	$Target | Add-Member -NotePropertyName endColumn -NotePropertyValue ([int]$Extent.EndColumnNumber)
	$Target | Add-Member -NotePropertyName startOffset -NotePropertyValue ([int]$Extent.StartOffset)
	$Target | Add-Member -NotePropertyName endOffset -NotePropertyValue ([int]$Extent.EndOffset)
}

function Get-ExpressionKind {
	param($Expression)
	if ($null -eq $Expression) { return "missing-expression" }
	$typeName = $Expression.GetType().Name
	if ($script:ExpressionKinds.ContainsKey($typeName)) { return $script:ExpressionKinds[$typeName] }
	return $typeName
}

function New-LiteralInfo {
	param(
		[bool]$IsLiteral,
		[string]$Kind,
		$Value,
		$UnresolvedReason
	)
	[pscustomobject]@{
		isLiteral = $IsLiteral
		kind = $Kind
		value = $Value
		unresolvedReason = $UnresolvedReason
	}
}

function Test-IntegralConstant {
	param([AllowNull()] $Value)
	return (
		$Value -is [sbyte] -or
		$Value -is [byte] -or
		$Value -is [int16] -or
		$Value -is [uint16] -or
		$Value -is [int32] -or
		$Value -is [uint32] -or
		$Value -is [int64] -or
		$Value -is [uint64]
	)
}

function Get-LiteralInfo {
	param($Expression)
	$kind = Get-ExpressionKind -Expression $Expression
	if ($null -eq $Expression) {
		return New-LiteralInfo -IsLiteral $false -Kind $kind -Value $null -UnresolvedReason "missing-expression"
	}

	if ($Expression -is [System.Management.Automation.Language.StringConstantExpressionAst]) {
		$value = [string]$Expression.Value
		if ($value.Length -gt $MaxLiteralChars) {
			$script:LiteralTruncated = $true
			return New-LiteralInfo -IsLiteral $false -Kind "string" -Value $null -UnresolvedReason "literal-too-large"
		}
		return New-LiteralInfo -IsLiteral $true -Kind "string" -Value $value -UnresolvedReason $null
	}

	if ($Expression -is [System.Management.Automation.Language.ExpandableStringExpressionAst]) {
		if ($Expression.NestedExpressions.Count -eq 0) {
			$value = [string]$Expression.Value
			if ($value.Length -le $MaxLiteralChars) {
				return New-LiteralInfo -IsLiteral $true -Kind "string" -Value $value -UnresolvedReason $null
			}
			$script:LiteralTruncated = $true
			return New-LiteralInfo -IsLiteral $false -Kind "string" -Value $null -UnresolvedReason "literal-too-large"
		}
		return New-LiteralInfo -IsLiteral $false -Kind "expandable-string" -Value $null -UnresolvedReason "expandable-string"
	}

	if ($Expression -is [System.Management.Automation.Language.ConstantExpressionAst]) {
		$value = $Expression.Value
		if (Test-IntegralConstant -Value $value) {
			$converted = [System.Convert]::ToString($value, [System.Globalization.CultureInfo]::InvariantCulture)
			if ($converted.Length -le $MaxLiteralChars) {
				return New-LiteralInfo -IsLiteral $true -Kind "number" -Value $converted -UnresolvedReason $null
			}
			$script:LiteralTruncated = $true
			return New-LiteralInfo -IsLiteral $false -Kind "number" -Value $null -UnresolvedReason "literal-too-large"
		}
		return New-LiteralInfo -IsLiteral $false -Kind "constant" -Value $null -UnresolvedReason "non-integral-constant"
	}

	return New-LiteralInfo -IsLiteral $false -Kind $kind -Value $null -UnresolvedReason $kind
}

function Get-CommandElementInfo {
	param($Element)
	$info = [pscustomobject]@{
		kind = "unknown"
		isLiteral = $false
		value = $null
		parameterName = $null
		parameterValue = $null
		unresolvedReason = $null
	}
	Add-SourceProperties -Target $info -Extent $Element.Extent -Limit $MaxExtentChars

	if ($Element -is [System.Management.Automation.Language.CommandParameterAst]) {
		$parameterName = [string]$Element.ParameterName
		$prefix = "-" + $parameterName
		$info.kind = "parameter"
		$info.parameterName = $parameterName
		if ($null -eq $Element.Argument) {
			if ($prefix.Length -le $MaxLiteralChars) {
				$info.isLiteral = $true
				$info.value = $prefix
			} else {
				$script:LiteralTruncated = $true
				$info.unresolvedReason = "literal-too-large"
			}
		} else {
			$argumentLiteral = Get-LiteralInfo -Expression $Element.Argument
			if ($argumentLiteral.IsLiteral) {
				$combined = $prefix + ":" + [string]$argumentLiteral.Value
				if ($combined.Length -le $MaxLiteralChars) {
					$info.isLiteral = $true
					$info.value = $combined
					$info.parameterValue = [string]$argumentLiteral.Value
				} else {
					$script:LiteralTruncated = $true
					$info.unresolvedReason = "literal-too-large"
				}
			} else {
				$info.unresolvedReason = $argumentLiteral.UnresolvedReason
				if ($null -eq $info.unresolvedReason) { $info.unresolvedReason = "nonliteral-parameter-argument" }
			}
		}
		return $info
	}

	$literal = Get-LiteralInfo -Expression $Element
	$info.kind = $literal.Kind
	$info.isLiteral = [bool]$literal.IsLiteral
	$info.value = $literal.Value
	$info.unresolvedReason = $literal.UnresolvedReason
	return $info
}

function Get-RedirectionInfo {
	param($Redirection)
	$info = [pscustomobject]@{
		kind = "unknown"
		fromStream = $null
		toStream = $null
		append = $null
		target = $null
	}
	Add-SourceProperties -Target $info -Extent $Redirection.Extent -Limit $MaxExtentChars

	if ($Redirection -is [System.Management.Automation.Language.FileRedirectionAst]) {
		$info.kind = "file"
		$info.fromStream = $Redirection.FromStream.ToString()
		$info.append = [bool]$Redirection.Append
		if ($null -ne $Redirection.Location) {
			$targetLiteral = Get-LiteralInfo -Expression $Redirection.Location
			$target = [pscustomobject]@{
				kind = $targetLiteral.Kind
				isLiteral = [bool]$targetLiteral.IsLiteral
				value = $targetLiteral.Value
				unresolvedReason = $targetLiteral.UnresolvedReason
			}
			Add-SourceProperties -Target $target -Extent $Redirection.Location.Extent -Limit $MaxExtentChars
			$info.target = $target
		}
		return $info
	}

	if ($Redirection -is [System.Management.Automation.Language.MergingRedirectionAst]) {
		$info.kind = "merge"
		$info.fromStream = $Redirection.FromStream.ToString()
		$info.toStream = $Redirection.ToStream.ToString()
		return $info
	}

	return $info
}

function Get-NestedContextKind {
	param($Node)
	if ($null -eq $Node) { return $null }
	$typeName = $Node.GetType().Name
	if ($script:NestedContextKinds.ContainsKey($typeName)) { return $script:NestedContextKinds[$typeName] }
	return $null
}

function Get-NestingContexts {
	param($Node)
	$contexts = New-Object "System.Collections.Generic.List[string]"
	$parent = $Node.Parent
	while ($null -ne $parent) {
		$kind = Get-NestedContextKind -Node $parent
		if ($null -ne $kind) { $contexts.Add($kind) }
		$parent = $parent.Parent
	}
	if ($contexts.Count -gt 1) { $contexts.Reverse() }
	return $contexts.ToArray()
}

function Get-DynamicConstructKind {
	param($Node)
	if ($null -eq $Node) { return $null }
	if ($Node -is [System.Management.Automation.Language.ExpandableStringExpressionAst] -and $Node.NestedExpressions.Count -eq 0) {
		return $null
	}
	$typeName = $Node.GetType().Name
	if ($script:DynamicConstructKinds.ContainsKey($typeName)) { return $script:DynamicConstructKinds[$typeName] }
	return $null
}

function Get-InvocationOperatorName {
	param([System.Management.Automation.Language.CommandAst]$Command)
	if ($Command.InvocationOperator -eq [System.Management.Automation.Language.TokenKind]::Ampersand) { return "call" }
	if ($Command.InvocationOperator -eq [System.Management.Automation.Language.TokenKind]::Dot) { return "dot-source" }
	return "none"
}

$inputText = [Console]::In.ReadToEnd()
$tokens = $null
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput($inputText, [ref]$tokens, [ref]$parseErrors)

$parseErrorInfos = New-Object "System.Collections.Generic.List[object]"
foreach ($parseError in $parseErrors) {
	$errorInfo = [pscustomobject]@{
		message = [string]$parseError.Message
		errorId = [string]$parseError.ErrorId
		incompleteInput = [bool]$parseError.IncompleteInput
	}
	Add-SourceProperties -Target $errorInfo -Extent $parseError.Extent -Limit $MaxExtentChars
	$parseErrorInfos.Add($errorInfo)
}

$hasComments = $false
$hasPipelines = $false
$hasPipelineChainOperators = $false
$hasSequentialOperators = $false
foreach ($token in $tokens) {
	$tokenKind = $token.Kind.ToString()
	if ($tokenKind -eq "Comment") { $hasComments = $true }
	elseif ($tokenKind -eq "Pipe") { $hasPipelines = $true }
	elseif ($tokenKind -eq "AndAnd" -or $tokenKind -eq "OrOr") { $hasPipelineChainOperators = $true }
	elseif ($tokenKind -eq "Semi") { $hasSequentialOperators = $true }
}

$allNodes = @($ast.FindAll({ param($node) return $true }, $true))
$commandNodes = @($allNodes | Where-Object { $_ -is [System.Management.Automation.Language.CommandAst] } | Sort-Object { $_.Extent.StartOffset })

$invocations = New-Object "System.Collections.Generic.List[object]"
$invocationsTruncated = $false
$invocationId = 0
foreach ($commandAst in $commandNodes) {
	if ($invocationId -ge $MaxInvocationCount) {
		$invocationsTruncated = $true
		break
	}

	$elementInfos = New-Object "System.Collections.Generic.List[object]"
	$allElementsLiteral = $commandAst.CommandElements.Count -gt 0
	foreach ($element in $commandAst.CommandElements) {
		$elementInfo = Get-CommandElementInfo -Element $element
		$elementInfos.Add($elementInfo)
		if (-not $elementInfo.IsLiteral) { $allElementsLiteral = $false }
	}

	$redirectionInfos = New-Object "System.Collections.Generic.List[object]"
	$hasDynamicRedirectionTarget = $false
	foreach ($redirection in @($commandAst.Redirections | Sort-Object { $_.Extent.StartOffset })) {
		$redirectionInfo = Get-RedirectionInfo -Redirection $redirection
		$redirectionInfos.Add($redirectionInfo)
		if ($null -ne $redirectionInfo.Target -and -not $redirectionInfo.Target.IsLiteral) { $hasDynamicRedirectionTarget = $true }
	}

	$nesting = @(Get-NestingContexts -Node $commandAst)
	$operatorName = Get-InvocationOperatorName -Command $commandAst
	$withheldReasons = New-Object "System.Collections.Generic.List[string]"
	if ($operatorName -ne "none") { $withheldReasons.Add("invocation-operator") }
	if (-not $allElementsLiteral) { $withheldReasons.Add("nonliteral-command-element") }
	if ($nesting.Count -gt 0) { $withheldReasons.Add("nested-context") }
	if ($hasDynamicRedirectionTarget) { $withheldReasons.Add("dynamic-redirection-target") }

	$literal = $null
	if ($allElementsLiteral) {
		$argv = New-Object "System.Collections.Generic.List[string]"
		foreach ($elementInfo in $elementInfos) { $argv.Add([string]$elementInfo.Value) }
		if ($argv.Count -gt 0) {
			$canonicalArgv = New-Object "System.Collections.Generic.List[string]"
			foreach ($value in $argv) { $canonicalArgv.Add($value) }
			$commandName = $argv[0]
			$canonicalCommandName = $commandName.ToLowerInvariant()
			$canonicalArgv[0] = $canonicalCommandName
			$literal = [pscustomobject]@{
				commandName = $commandName
				canonicalCommandName = $canonicalCommandName
				argv = $argv.ToArray()
				canonicalArgv = $canonicalArgv.ToArray()
			}
		}
	}

	$background = $false
	$pipeline = $commandAst.Parent
	while ($null -ne $pipeline -and -not ($pipeline -is [System.Management.Automation.Language.PipelineAst])) { $pipeline = $pipeline.Parent }
	if ($null -ne $pipeline) { $background = [bool]$pipeline.Background }

	$invocation = [pscustomobject]@{
		id = $invocationId
		invocationOperator = $operatorName
		resolution = $(if ($withheldReasons.Count -eq 0) { "static" } else { "withheld" })
		withheldReasons = $withheldReasons.ToArray()
		nesting = $nesting
		depth = $nesting.Count
		literal = $literal
		elements = $elementInfos.ToArray()
		redirections = $redirectionInfos.ToArray()
		background = $background
	}
	Add-SourceProperties -Target $invocation -Extent $commandAst.Extent -Limit $MaxExtentChars
	$invocations.Add($invocation)
	$invocationId++
}

if ($invocationId -lt $commandNodes.Count) { $invocationsTruncated = $true }

$hasControlFlow = $false
$hasAssignments = $false
$hasExpressionPipelines = $false
$hasRedirections = $false
$hasBackgroundOperators = $false
$hasInvocationOperators = $false
$dynamicConstructs = New-Object "System.Collections.Generic.List[object]"
$dynamicConstructsTotal = 0
$dynamicConstructsTruncated = $false

foreach ($node in $allNodes) {
	$typeName = $node.GetType().Name
	if ($script:ControlFlowTypeNames.ContainsKey($typeName)) { $hasControlFlow = $true }
	if ($node -is [System.Management.Automation.Language.AssignmentStatementAst]) { $hasAssignments = $true }
	if ($node -is [System.Management.Automation.Language.PipelineAst]) {
		if ($node.Background) { $hasBackgroundOperators = $true }
		foreach ($pipelineElement in $node.PipelineElements) {
			if (-not ($pipelineElement -is [System.Management.Automation.Language.CommandAst])) { $hasExpressionPipelines = $true }
		}
	}
	if ($node -is [System.Management.Automation.Language.CommandAst]) {
		if ($node.Redirections.Count -gt 0) { $hasRedirections = $true }
		if ((Get-InvocationOperatorName -Command $node) -ne "none") { $hasInvocationOperators = $true }
	}

	$dynamicKind = Get-DynamicConstructKind -Node $node
	if ($null -ne $dynamicKind) {
		$dynamicConstructsTotal++
		if ($dynamicConstructs.Count -lt $MaxDynamicConstructCount) {
			$dynamicInfo = [pscustomobject]@{ kind = $dynamicKind }
			Add-SourceProperties -Target $dynamicInfo -Extent $node.Extent -Limit $MaxExtentChars
			$dynamicConstructs.Add($dynamicInfo)
		} else {
			$dynamicConstructsTruncated = $true
		}
	}
}

foreach ($commandAst in $commandNodes) {
	if ((Get-InvocationOperatorName -Command $commandAst) -eq "none") { continue }
	$dynamicConstructsTotal++
	if ($dynamicConstructs.Count -lt $MaxDynamicConstructCount) {
		$dynamicInfo = [pscustomobject]@{ kind = "invocation-operator" }
		Add-SourceProperties -Target $dynamicInfo -Extent $commandAst.Extent -Limit $MaxExtentChars
		$dynamicConstructs.Add($dynamicInfo)
	} else {
		$dynamicConstructsTruncated = $true
	}
}

$statementCount = 0
if ($null -ne $ast.EndBlock) { $statementCount = $ast.EndBlock.Statements.Count }
$valid = $parseErrors.Count -eq 0
$analysisComplete = $valid -and -not $invocationsTruncated -and -not $dynamicConstructsTruncated

$result = [pscustomobject]@{
	protocolVersion = 1
	valid = $valid
	analysisComplete = $analysisComplete
	parseErrors = $parseErrorInfos.ToArray()
	invocations = $invocations.ToArray()
	invocationsTotal = $commandNodes.Count
	control = [pscustomobject]@{
		hasComments = $hasComments
		hasPipelines = $hasPipelines
		hasPipelineChainOperators = $hasPipelineChainOperators
		hasBackgroundOperators = $hasBackgroundOperators
		hasSequentialOperators = $hasSequentialOperators
		hasMultipleStatements = ($statementCount -gt 1)
		hasRedirections = $hasRedirections
		hasControlFlow = $hasControlFlow
		hasAssignments = $hasAssignments
		hasExpressionPipelines = $hasExpressionPipelines
		hasInvocationOperators = $hasInvocationOperators
		statementCount = $statementCount
	}
	dynamicConstructs = $dynamicConstructs.ToArray()
	dynamicConstructsTotal = $dynamicConstructsTotal
	hasUnresolvedDynamicConstructs = ($dynamicConstructsTotal -gt 0)
	truncation = [pscustomobject]@{
		invocations = $invocationsTruncated
		dynamicConstructs = $dynamicConstructsTruncated
		rawText = [bool]$script:RawTextTruncated
		literals = [bool]$script:LiteralTruncated
	}
	engine = [pscustomobject]@{
		psVersion = $PSVersionTable.PSVersion.ToString()
		psEdition = [string]$PSVersionTable.PSEdition
	}
}

[Console]::Out.Write(($result | ConvertTo-Json -Depth 10 -Compress))
