/* eslint-disable @typescript-eslint/no-duplicate-enum-values -- TypeScript aliases are part of the protocol. */
// Generated from typescript@7.1.2 by scripts/generate-ts7-ast-schema.mjs.
// TypeScript is Copyright Microsoft Corporation, licensed under Apache-2.0.
// Regenerate when changing the TypeScript pin; do not edit by hand.

export enum InternalSymbolName {
    Call = "__call",
    Constructor = "__constructor",
    New = "__new",
    Index = "__index",
    ExportStar = "__export",
    Global = "__global",
    Missing = "__missing",
    Type = "__type",
    Object = "__object",
    JSXAttributes = "__jsxAttributes",
    Class = "__class",
    Function = "__function",
    Computed = "__computed",
    AssignmentDeclaration = "__assignment",
    InstantiationExpression = "__instantiationExpression",
    ImportAttributes = "__importAttributes",
    ExportEquals = "export=",
    Default = "default",
    This = "this",
    ModuleExports = "module.exports",
}

export enum ModifierFlags {
    None = 0,
    Public = 1 << 0,
    Private = 1 << 1,
    Protected = 1 << 2,
    Readonly = 1 << 3,
    Override = 1 << 4,
    Export = 1 << 5,
    Abstract = 1 << 6,
    Ambient = 1 << 7,
    Static = 1 << 8,
    Accessor = 1 << 9,
    Async = 1 << 10,
    Default = 1 << 11,
    Const = 1 << 12,
    In = 1 << 13,
    Out = 1 << 14,
    Decorator = 1 << 15,
    Deprecated = 1 << 16,
    JSDocPublic = 1 << 23,
    JSDocPrivate = 1 << 24,
    JSDocProtected = 1 << 25,
    JSDocReadonly = 1 << 26,
    JSDocOverride = 1 << 27,
    HasComputedJSDocModifiers = 1 << 28,
    HasComputedFlags = 1 << 29,
    SyntacticOrJSDocModifiers = Public | Private | Protected | Readonly | Override,
    SyntacticOnlyModifiers = Export | Ambient | Abstract | Static | Accessor | Async | Default | Const | In | Out | Decorator,
    SyntacticModifiers = SyntacticOrJSDocModifiers | SyntacticOnlyModifiers,
    JSDocCacheOnlyModifiers = JSDocPublic | JSDocPrivate | JSDocProtected | JSDocReadonly | JSDocOverride,
    JSDocOnlyModifiers = Deprecated,
    NonCacheOnlyModifiers = SyntacticOrJSDocModifiers | SyntacticOnlyModifiers | JSDocOnlyModifiers,
    AccessibilityModifier = Public | Private | Protected,
    ParameterPropertyModifier = AccessibilityModifier | Readonly | Override,
    NonPublicAccessibilityModifier = Private | Protected,
    TypeScriptModifier = Ambient | Public | Private | Protected | Readonly | Abstract | Const | Override | In | Out,
    ExportDefault = Export | Default,
    All = Export | Ambient | Public | Private | Protected | Static | Readonly | Abstract | Accessor | Async | Default | Const | Deprecated | Override | In | Out | Decorator,
    Modifier = All & ~Decorator,
    JavaScript = Export | Static | Accessor | Async | Default,
}

export enum NodeFlags {
    None = 0,
    Let = 1 << 0,
    Const = 1 << 1,
    Using = 1 << 2,
    Reparsed = 1 << 3,
    Synthesized = 1 << 4,
    OptionalChain = 1 << 5,
    ExportContext = 1 << 6,
    ContainsThis = 1 << 7,
    HasImplicitReturn = 1 << 8,
    HasExplicitReturn = 1 << 9,
    DisallowInContext = 1 << 10,
    YieldContext = 1 << 11,
    DecoratorContext = 1 << 12,
    AwaitContext = 1 << 13,
    DisallowConditionalTypesContext = 1 << 14,
    ThisNodeHasError = 1 << 15,
    JavaScriptFile = 1 << 16,
    ThisNodeOrAnySubNodesHasError = 1 << 17,
    HasAsyncFunctions = 1 << 18,
    PossiblyContainsDynamicImport = 1 << 19,
    PossiblyContainsImportMeta = 1 << 20,
    HasJSDoc = 1 << 21,
    JSDoc = 1 << 22,
    Ambient = 1 << 23,
    InWithStatement = 1 << 24,
    JsonFile = 1 << 25,
    PossiblyContainsDeprecatedTag = 1 << 26,
    Unreachable = 1 << 27,
    ReparserTransformedLiteral = 1 << 28,
    BlockScoped = Let | Const | Using,
    Constant = Const | Using,
    AwaitUsing = Const | Using,
    ReachabilityCheckFlags = HasImplicitReturn | HasExplicitReturn,
    ReachabilityAndEmitFlags = ReachabilityCheckFlags | HasAsyncFunctions,
    ContextFlags = DisallowInContext | DisallowConditionalTypesContext | YieldContext | DecoratorContext | AwaitContext | JavaScriptFile | InWithStatement | Ambient,
    TypeExcludesFlags = YieldContext | AwaitContext,
    PermanentlySetIncrementalFlags = PossiblyContainsDynamicImport | PossiblyContainsImportMeta,
    IdentifierHasExtendedUnicodeEscape = ContainsThis,
    IdentifierIsInJSDocNamespace = HasAsyncFunctions,
    NestedNamespace = OptionalChain,
}

export enum ScriptKind {
    Unknown = 0,
    JS = 1,
    JSX = 2,
    TS = 3,
    TSX = 4,
    JSON = 6,
}

export enum ScriptTarget {
    ES2015 = 2,
    ES2016 = 3,
    ES2017 = 4,
    ES2018 = 5,
    ES2019 = 6,
    ES2020 = 7,
    ES2021 = 8,
    ES2022 = 9,
    ES2023 = 10,
    ES2024 = 11,
    ES2025 = 12,
    ES2026 = 13,
    ESNext = 99,
    JSON = 100,
    Latest = ESNext,
}

/** Numeric lookup with the SDK's aliases and undefined for unknown values. */
export function scriptTargetName(value: number): string | undefined {
  switch (value) {
    case 2: return "ES2015";
    case 3: return "ES2016";
    case 4: return "ES2017";
    case 5: return "ES2018";
    case 6: return "ES2019";
    case 7: return "ES2020";
    case 8: return "ES2021";
    case 9: return "ES2022";
    case 10: return "ES2023";
    case 11: return "ES2024";
    case 12: return "ES2025";
    case 13: return "ES2026";
    case 99: return "Latest";
    case 100: return "JSON";
    default: return undefined;
  }
}

export enum SyntaxKind {
    Unknown = 0,
    EndOfFile = 1,
    SingleLineCommentTrivia = 2,
    MultiLineCommentTrivia = 3,
    NewLineTrivia = 4,
    WhitespaceTrivia = 5,
    ConflictMarkerTrivia = 6,
    NonTextFileMarkerTrivia = 7,
    NumericLiteral = 8,
    BigIntLiteral = 9,
    StringLiteral = 10,
    JsxText = 11,
    JsxTextAllWhiteSpaces = 12,
    RegularExpressionLiteral = 13,
    NoSubstitutionTemplateLiteral = 14,
    TemplateHead = 15,
    TemplateMiddle = 16,
    TemplateTail = 17,
    OpenBraceToken = 18,
    CloseBraceToken = 19,
    OpenParenToken = 20,
    CloseParenToken = 21,
    OpenBracketToken = 22,
    CloseBracketToken = 23,
    DotToken = 24,
    DotDotDotToken = 25,
    SemicolonToken = 26,
    CommaToken = 27,
    QuestionDotToken = 28,
    LessThanToken = 29,
    LessThanSlashToken = 30,
    GreaterThanToken = 31,
    LessThanEqualsToken = 32,
    GreaterThanEqualsToken = 33,
    EqualsEqualsToken = 34,
    ExclamationEqualsToken = 35,
    EqualsEqualsEqualsToken = 36,
    ExclamationEqualsEqualsToken = 37,
    EqualsGreaterThanToken = 38,
    PlusToken = 39,
    MinusToken = 40,
    AsteriskToken = 41,
    AsteriskAsteriskToken = 42,
    SlashToken = 43,
    PercentToken = 44,
    PlusPlusToken = 45,
    MinusMinusToken = 46,
    LessThanLessThanToken = 47,
    GreaterThanGreaterThanToken = 48,
    GreaterThanGreaterThanGreaterThanToken = 49,
    AmpersandToken = 50,
    BarToken = 51,
    CaretToken = 52,
    ExclamationToken = 53,
    TildeToken = 54,
    AmpersandAmpersandToken = 55,
    BarBarToken = 56,
    QuestionToken = 57,
    ColonToken = 58,
    AtToken = 59,
    QuestionQuestionToken = 60,
    BacktickToken = 61,
    HashToken = 62,
    EqualsToken = 63,
    PlusEqualsToken = 64,
    MinusEqualsToken = 65,
    AsteriskEqualsToken = 66,
    AsteriskAsteriskEqualsToken = 67,
    SlashEqualsToken = 68,
    PercentEqualsToken = 69,
    LessThanLessThanEqualsToken = 70,
    GreaterThanGreaterThanEqualsToken = 71,
    GreaterThanGreaterThanGreaterThanEqualsToken = 72,
    AmpersandEqualsToken = 73,
    BarEqualsToken = 74,
    BarBarEqualsToken = 75,
    AmpersandAmpersandEqualsToken = 76,
    QuestionQuestionEqualsToken = 77,
    CaretEqualsToken = 78,
    Identifier = 79,
    PrivateIdentifier = 80,
    JSDocCommentTextToken = 81,
    BreakKeyword = 82,
    CaseKeyword = 83,
    CatchKeyword = 84,
    ClassKeyword = 85,
    ConstKeyword = 86,
    ContinueKeyword = 87,
    DebuggerKeyword = 88,
    DefaultKeyword = 89,
    DeleteKeyword = 90,
    DoKeyword = 91,
    ElseKeyword = 92,
    EnumKeyword = 93,
    ExportKeyword = 94,
    ExtendsKeyword = 95,
    FalseKeyword = 96,
    FinallyKeyword = 97,
    ForKeyword = 98,
    FunctionKeyword = 99,
    IfKeyword = 100,
    ImportKeyword = 101,
    InKeyword = 102,
    InstanceOfKeyword = 103,
    NewKeyword = 104,
    NullKeyword = 105,
    ReturnKeyword = 106,
    SuperKeyword = 107,
    SwitchKeyword = 108,
    ThisKeyword = 109,
    ThrowKeyword = 110,
    TrueKeyword = 111,
    TryKeyword = 112,
    TypeOfKeyword = 113,
    VarKeyword = 114,
    VoidKeyword = 115,
    WhileKeyword = 116,
    WithKeyword = 117,
    ImplementsKeyword = 118,
    InterfaceKeyword = 119,
    LetKeyword = 120,
    PackageKeyword = 121,
    PrivateKeyword = 122,
    ProtectedKeyword = 123,
    PublicKeyword = 124,
    StaticKeyword = 125,
    YieldKeyword = 126,
    AbstractKeyword = 127,
    AccessorKeyword = 128,
    AsKeyword = 129,
    AssertsKeyword = 130,
    AssertKeyword = 131,
    AnyKeyword = 132,
    AsyncKeyword = 133,
    AwaitKeyword = 134,
    BooleanKeyword = 135,
    ConstructorKeyword = 136,
    DeclareKeyword = 137,
    GetKeyword = 138,
    InferKeyword = 139,
    IntrinsicKeyword = 140,
    IsKeyword = 141,
    KeyOfKeyword = 142,
    ModuleKeyword = 143,
    NamespaceKeyword = 144,
    NeverKeyword = 145,
    OutKeyword = 146,
    ReadonlyKeyword = 147,
    RequireKeyword = 148,
    NumberKeyword = 149,
    ObjectKeyword = 150,
    SatisfiesKeyword = 151,
    SetKeyword = 152,
    StringKeyword = 153,
    SymbolKeyword = 154,
    TypeKeyword = 155,
    UndefinedKeyword = 156,
    UniqueKeyword = 157,
    UnknownKeyword = 158,
    UsingKeyword = 159,
    FromKeyword = 160,
    GlobalKeyword = 161,
    BigIntKeyword = 162,
    OverrideKeyword = 163,
    OfKeyword = 164,
    DeferKeyword = 165,
    SourceKeyword = 166,
    QualifiedName = 167,
    ComputedPropertyName = 168,
    TypeParameter = 169,
    Parameter = 170,
    Decorator = 171,
    PropertySignature = 172,
    PropertyDeclaration = 173,
    MethodSignature = 174,
    MethodDeclaration = 175,
    ClassStaticBlockDeclaration = 176,
    Constructor = 177,
    GetAccessor = 178,
    SetAccessor = 179,
    CallSignature = 180,
    ConstructSignature = 181,
    IndexSignature = 182,
    TypePredicate = 183,
    TypeReference = 184,
    FunctionType = 185,
    ConstructorType = 186,
    TypeQuery = 187,
    TypeLiteral = 188,
    ArrayType = 189,
    TupleType = 190,
    OptionalType = 191,
    RestType = 192,
    UnionType = 193,
    IntersectionType = 194,
    ConditionalType = 195,
    InferType = 196,
    ParenthesizedType = 197,
    ThisType = 198,
    TypeOperator = 199,
    IndexedAccessType = 200,
    MappedType = 201,
    LiteralType = 202,
    NamedTupleMember = 203,
    TemplateLiteralType = 204,
    TemplateLiteralTypeSpan = 205,
    ImportType = 206,
    ObjectBindingPattern = 207,
    ArrayBindingPattern = 208,
    BindingElement = 209,
    ArrayLiteralExpression = 210,
    ObjectLiteralExpression = 211,
    PropertyAccessExpression = 212,
    ElementAccessExpression = 213,
    CallExpression = 214,
    NewExpression = 215,
    TaggedTemplateExpression = 216,
    TypeAssertionExpression = 217,
    ParenthesizedExpression = 218,
    FunctionExpression = 219,
    ArrowFunction = 220,
    DeleteExpression = 221,
    TypeOfExpression = 222,
    VoidExpression = 223,
    AwaitExpression = 224,
    PrefixUnaryExpression = 225,
    PostfixUnaryExpression = 226,
    BinaryExpression = 227,
    ConditionalExpression = 228,
    TemplateExpression = 229,
    YieldExpression = 230,
    SpreadElement = 231,
    ClassExpression = 232,
    OmittedExpression = 233,
    ExpressionWithTypeArguments = 234,
    AsExpression = 235,
    NonNullExpression = 236,
    MetaProperty = 237,
    SyntheticExpression = 238,
    SatisfiesExpression = 239,
    TemplateSpan = 240,
    SemicolonClassElement = 241,
    Block = 242,
    EmptyStatement = 243,
    VariableStatement = 244,
    ExpressionStatement = 245,
    IfStatement = 246,
    DoStatement = 247,
    WhileStatement = 248,
    ForStatement = 249,
    ForInStatement = 250,
    ForOfStatement = 251,
    ContinueStatement = 252,
    BreakStatement = 253,
    ReturnStatement = 254,
    WithStatement = 255,
    SwitchStatement = 256,
    LabeledStatement = 257,
    ThrowStatement = 258,
    TryStatement = 259,
    DebuggerStatement = 260,
    VariableDeclaration = 261,
    VariableDeclarationList = 262,
    FunctionDeclaration = 263,
    ClassDeclaration = 264,
    InterfaceDeclaration = 265,
    TypeAliasDeclaration = 266,
    EnumDeclaration = 267,
    ModuleDeclaration = 268,
    ModuleBlock = 269,
    CaseBlock = 270,
    NamespaceExportDeclaration = 271,
    ImportEqualsDeclaration = 272,
    ImportDeclaration = 273,
    ImportClause = 274,
    NamespaceImport = 275,
    NamedImports = 276,
    ImportSpecifier = 277,
    ExportAssignment = 278,
    ExportDeclaration = 279,
    NamedExports = 280,
    NamespaceExport = 281,
    ExportSpecifier = 282,
    MissingDeclaration = 283,
    ExternalModuleReference = 284,
    JsxElement = 285,
    JsxSelfClosingElement = 286,
    JsxOpeningElement = 287,
    JsxClosingElement = 288,
    JsxFragment = 289,
    JsxOpeningFragment = 290,
    JsxClosingFragment = 291,
    JsxAttribute = 292,
    JsxAttributes = 293,
    JsxSpreadAttribute = 294,
    JsxExpression = 295,
    JsxNamespacedName = 296,
    CaseClause = 297,
    DefaultClause = 298,
    HeritageClause = 299,
    CatchClause = 300,
    ImportAttributes = 301,
    ImportAttribute = 302,
    PropertyAssignment = 303,
    ShorthandPropertyAssignment = 304,
    SpreadAssignment = 305,
    EnumMember = 306,
    SourceFile = 307,
    JSDocTypeExpression = 308,
    JSDocNameReference = 309,
    JSDocAllType = 310,
    JSDocNullableType = 311,
    JSDocNonNullableType = 312,
    JSDocOptionalType = 313,
    JSDocVariadicType = 314,
    JSDoc = 315,
    JSDocText = 316,
    JSDocTypeLiteral = 317,
    JSDocSignature = 318,
    JSDocLink = 319,
    JSDocLinkCode = 320,
    JSDocLinkPlain = 321,
    JSDocUnknownTag = 322,
    JSDocAugmentsTag = 323,
    JSDocImplementsTag = 324,
    JSDocDeprecatedTag = 325,
    JSDocPublicTag = 326,
    JSDocPrivateTag = 327,
    JSDocProtectedTag = 328,
    JSDocReadonlyTag = 329,
    JSDocOverrideTag = 330,
    JSDocCallbackTag = 331,
    JSDocOverloadTag = 332,
    JSDocParameterTag = 333,
    JSDocReturnTag = 334,
    JSDocThisTag = 335,
    JSDocTypeTag = 336,
    JSDocTemplateTag = 337,
    JSDocTypedefTag = 338,
    JSDocSeeTag = 339,
    JSDocPropertyTag = 340,
    JSDocThrowsTag = 341,
    JSDocSatisfiesTag = 342,
    JSDocImportTag = 343,
    SyntaxList = 344,
    JSTypeAliasDeclaration = 345,
    JSImportDeclaration = 346,
    NotEmittedStatement = 347,
    PartiallyEmittedExpression = 348,
    SyntheticReferenceExpression = 349,
    NotEmittedTypeElement = 350,
    Count = 351,
    FirstAssignment = EqualsToken,
    LastAssignment = CaretEqualsToken,
    FirstCompoundAssignment = PlusEqualsToken,
    LastCompoundAssignment = CaretEqualsToken,
    FirstReservedWord = BreakKeyword,
    LastReservedWord = WithKeyword,
    FirstKeyword = BreakKeyword,
    LastKeyword = SourceKeyword,
    FirstFutureReservedWord = ImplementsKeyword,
    LastFutureReservedWord = YieldKeyword,
    FirstTypeNode = TypePredicate,
    LastTypeNode = ImportType,
    FirstPunctuation = OpenBraceToken,
    LastPunctuation = CaretEqualsToken,
    FirstToken = Unknown,
    LastToken = LastKeyword,
    FirstLiteralToken = NumericLiteral,
    LastLiteralToken = NoSubstitutionTemplateLiteral,
    FirstTemplateToken = NoSubstitutionTemplateLiteral,
    LastTemplateToken = TemplateTail,
    FirstBinaryOperator = LessThanToken,
    LastBinaryOperator = CaretEqualsToken,
    FirstStatement = VariableStatement,
    LastStatement = DebuggerStatement,
    FirstNode = QualifiedName,
    FirstJSDocNode = JSDocTypeExpression,
    LastJSDocNode = JSDocImportTag,
    FirstJSDocTagNode = JSDocUnknownTag,
    LastJSDocTagNode = JSDocImportTag,
    FirstContextualKeyword = AbstractKeyword,
    LastContextualKeyword = SourceKeyword,
    LastUnaryOperator = TildeToken,
    FirstTriviaToken = SingleLineCommentTrivia,
    LastTriviaToken = ConflictMarkerTrivia,
}

/** Numeric lookup with the SDK's aliases and undefined for unknown values. */
export function syntaxKindName(value: number): string | undefined {
  switch (value) {
    case 0: return "FirstToken";
    case 1: return "EndOfFile";
    case 2: return "FirstTriviaToken";
    case 3: return "MultiLineCommentTrivia";
    case 4: return "NewLineTrivia";
    case 5: return "WhitespaceTrivia";
    case 6: return "LastTriviaToken";
    case 7: return "NonTextFileMarkerTrivia";
    case 8: return "FirstLiteralToken";
    case 9: return "BigIntLiteral";
    case 10: return "StringLiteral";
    case 11: return "JsxText";
    case 12: return "JsxTextAllWhiteSpaces";
    case 13: return "RegularExpressionLiteral";
    case 14: return "FirstTemplateToken";
    case 15: return "TemplateHead";
    case 16: return "TemplateMiddle";
    case 17: return "LastTemplateToken";
    case 18: return "FirstPunctuation";
    case 19: return "CloseBraceToken";
    case 20: return "OpenParenToken";
    case 21: return "CloseParenToken";
    case 22: return "OpenBracketToken";
    case 23: return "CloseBracketToken";
    case 24: return "DotToken";
    case 25: return "DotDotDotToken";
    case 26: return "SemicolonToken";
    case 27: return "CommaToken";
    case 28: return "QuestionDotToken";
    case 29: return "FirstBinaryOperator";
    case 30: return "LessThanSlashToken";
    case 31: return "GreaterThanToken";
    case 32: return "LessThanEqualsToken";
    case 33: return "GreaterThanEqualsToken";
    case 34: return "EqualsEqualsToken";
    case 35: return "ExclamationEqualsToken";
    case 36: return "EqualsEqualsEqualsToken";
    case 37: return "ExclamationEqualsEqualsToken";
    case 38: return "EqualsGreaterThanToken";
    case 39: return "PlusToken";
    case 40: return "MinusToken";
    case 41: return "AsteriskToken";
    case 42: return "AsteriskAsteriskToken";
    case 43: return "SlashToken";
    case 44: return "PercentToken";
    case 45: return "PlusPlusToken";
    case 46: return "MinusMinusToken";
    case 47: return "LessThanLessThanToken";
    case 48: return "GreaterThanGreaterThanToken";
    case 49: return "GreaterThanGreaterThanGreaterThanToken";
    case 50: return "AmpersandToken";
    case 51: return "BarToken";
    case 52: return "CaretToken";
    case 53: return "ExclamationToken";
    case 54: return "LastUnaryOperator";
    case 55: return "AmpersandAmpersandToken";
    case 56: return "BarBarToken";
    case 57: return "QuestionToken";
    case 58: return "ColonToken";
    case 59: return "AtToken";
    case 60: return "QuestionQuestionToken";
    case 61: return "BacktickToken";
    case 62: return "HashToken";
    case 63: return "FirstAssignment";
    case 64: return "FirstCompoundAssignment";
    case 65: return "MinusEqualsToken";
    case 66: return "AsteriskEqualsToken";
    case 67: return "AsteriskAsteriskEqualsToken";
    case 68: return "SlashEqualsToken";
    case 69: return "PercentEqualsToken";
    case 70: return "LessThanLessThanEqualsToken";
    case 71: return "GreaterThanGreaterThanEqualsToken";
    case 72: return "GreaterThanGreaterThanGreaterThanEqualsToken";
    case 73: return "AmpersandEqualsToken";
    case 74: return "BarEqualsToken";
    case 75: return "BarBarEqualsToken";
    case 76: return "AmpersandAmpersandEqualsToken";
    case 77: return "QuestionQuestionEqualsToken";
    case 78: return "LastBinaryOperator";
    case 79: return "Identifier";
    case 80: return "PrivateIdentifier";
    case 81: return "JSDocCommentTextToken";
    case 82: return "FirstKeyword";
    case 83: return "CaseKeyword";
    case 84: return "CatchKeyword";
    case 85: return "ClassKeyword";
    case 86: return "ConstKeyword";
    case 87: return "ContinueKeyword";
    case 88: return "DebuggerKeyword";
    case 89: return "DefaultKeyword";
    case 90: return "DeleteKeyword";
    case 91: return "DoKeyword";
    case 92: return "ElseKeyword";
    case 93: return "EnumKeyword";
    case 94: return "ExportKeyword";
    case 95: return "ExtendsKeyword";
    case 96: return "FalseKeyword";
    case 97: return "FinallyKeyword";
    case 98: return "ForKeyword";
    case 99: return "FunctionKeyword";
    case 100: return "IfKeyword";
    case 101: return "ImportKeyword";
    case 102: return "InKeyword";
    case 103: return "InstanceOfKeyword";
    case 104: return "NewKeyword";
    case 105: return "NullKeyword";
    case 106: return "ReturnKeyword";
    case 107: return "SuperKeyword";
    case 108: return "SwitchKeyword";
    case 109: return "ThisKeyword";
    case 110: return "ThrowKeyword";
    case 111: return "TrueKeyword";
    case 112: return "TryKeyword";
    case 113: return "TypeOfKeyword";
    case 114: return "VarKeyword";
    case 115: return "VoidKeyword";
    case 116: return "WhileKeyword";
    case 117: return "LastReservedWord";
    case 118: return "FirstFutureReservedWord";
    case 119: return "InterfaceKeyword";
    case 120: return "LetKeyword";
    case 121: return "PackageKeyword";
    case 122: return "PrivateKeyword";
    case 123: return "ProtectedKeyword";
    case 124: return "PublicKeyword";
    case 125: return "StaticKeyword";
    case 126: return "LastFutureReservedWord";
    case 127: return "FirstContextualKeyword";
    case 128: return "AccessorKeyword";
    case 129: return "AsKeyword";
    case 130: return "AssertsKeyword";
    case 131: return "AssertKeyword";
    case 132: return "AnyKeyword";
    case 133: return "AsyncKeyword";
    case 134: return "AwaitKeyword";
    case 135: return "BooleanKeyword";
    case 136: return "ConstructorKeyword";
    case 137: return "DeclareKeyword";
    case 138: return "GetKeyword";
    case 139: return "InferKeyword";
    case 140: return "IntrinsicKeyword";
    case 141: return "IsKeyword";
    case 142: return "KeyOfKeyword";
    case 143: return "ModuleKeyword";
    case 144: return "NamespaceKeyword";
    case 145: return "NeverKeyword";
    case 146: return "OutKeyword";
    case 147: return "ReadonlyKeyword";
    case 148: return "RequireKeyword";
    case 149: return "NumberKeyword";
    case 150: return "ObjectKeyword";
    case 151: return "SatisfiesKeyword";
    case 152: return "SetKeyword";
    case 153: return "StringKeyword";
    case 154: return "SymbolKeyword";
    case 155: return "TypeKeyword";
    case 156: return "UndefinedKeyword";
    case 157: return "UniqueKeyword";
    case 158: return "UnknownKeyword";
    case 159: return "UsingKeyword";
    case 160: return "FromKeyword";
    case 161: return "GlobalKeyword";
    case 162: return "BigIntKeyword";
    case 163: return "OverrideKeyword";
    case 164: return "OfKeyword";
    case 165: return "DeferKeyword";
    case 166: return "LastContextualKeyword";
    case 167: return "FirstNode";
    case 168: return "ComputedPropertyName";
    case 169: return "TypeParameter";
    case 170: return "Parameter";
    case 171: return "Decorator";
    case 172: return "PropertySignature";
    case 173: return "PropertyDeclaration";
    case 174: return "MethodSignature";
    case 175: return "MethodDeclaration";
    case 176: return "ClassStaticBlockDeclaration";
    case 177: return "Constructor";
    case 178: return "GetAccessor";
    case 179: return "SetAccessor";
    case 180: return "CallSignature";
    case 181: return "ConstructSignature";
    case 182: return "IndexSignature";
    case 183: return "FirstTypeNode";
    case 184: return "TypeReference";
    case 185: return "FunctionType";
    case 186: return "ConstructorType";
    case 187: return "TypeQuery";
    case 188: return "TypeLiteral";
    case 189: return "ArrayType";
    case 190: return "TupleType";
    case 191: return "OptionalType";
    case 192: return "RestType";
    case 193: return "UnionType";
    case 194: return "IntersectionType";
    case 195: return "ConditionalType";
    case 196: return "InferType";
    case 197: return "ParenthesizedType";
    case 198: return "ThisType";
    case 199: return "TypeOperator";
    case 200: return "IndexedAccessType";
    case 201: return "MappedType";
    case 202: return "LiteralType";
    case 203: return "NamedTupleMember";
    case 204: return "TemplateLiteralType";
    case 205: return "TemplateLiteralTypeSpan";
    case 206: return "LastTypeNode";
    case 207: return "ObjectBindingPattern";
    case 208: return "ArrayBindingPattern";
    case 209: return "BindingElement";
    case 210: return "ArrayLiteralExpression";
    case 211: return "ObjectLiteralExpression";
    case 212: return "PropertyAccessExpression";
    case 213: return "ElementAccessExpression";
    case 214: return "CallExpression";
    case 215: return "NewExpression";
    case 216: return "TaggedTemplateExpression";
    case 217: return "TypeAssertionExpression";
    case 218: return "ParenthesizedExpression";
    case 219: return "FunctionExpression";
    case 220: return "ArrowFunction";
    case 221: return "DeleteExpression";
    case 222: return "TypeOfExpression";
    case 223: return "VoidExpression";
    case 224: return "AwaitExpression";
    case 225: return "PrefixUnaryExpression";
    case 226: return "PostfixUnaryExpression";
    case 227: return "BinaryExpression";
    case 228: return "ConditionalExpression";
    case 229: return "TemplateExpression";
    case 230: return "YieldExpression";
    case 231: return "SpreadElement";
    case 232: return "ClassExpression";
    case 233: return "OmittedExpression";
    case 234: return "ExpressionWithTypeArguments";
    case 235: return "AsExpression";
    case 236: return "NonNullExpression";
    case 237: return "MetaProperty";
    case 238: return "SyntheticExpression";
    case 239: return "SatisfiesExpression";
    case 240: return "TemplateSpan";
    case 241: return "SemicolonClassElement";
    case 242: return "Block";
    case 243: return "EmptyStatement";
    case 244: return "FirstStatement";
    case 245: return "ExpressionStatement";
    case 246: return "IfStatement";
    case 247: return "DoStatement";
    case 248: return "WhileStatement";
    case 249: return "ForStatement";
    case 250: return "ForInStatement";
    case 251: return "ForOfStatement";
    case 252: return "ContinueStatement";
    case 253: return "BreakStatement";
    case 254: return "ReturnStatement";
    case 255: return "WithStatement";
    case 256: return "SwitchStatement";
    case 257: return "LabeledStatement";
    case 258: return "ThrowStatement";
    case 259: return "TryStatement";
    case 260: return "LastStatement";
    case 261: return "VariableDeclaration";
    case 262: return "VariableDeclarationList";
    case 263: return "FunctionDeclaration";
    case 264: return "ClassDeclaration";
    case 265: return "InterfaceDeclaration";
    case 266: return "TypeAliasDeclaration";
    case 267: return "EnumDeclaration";
    case 268: return "ModuleDeclaration";
    case 269: return "ModuleBlock";
    case 270: return "CaseBlock";
    case 271: return "NamespaceExportDeclaration";
    case 272: return "ImportEqualsDeclaration";
    case 273: return "ImportDeclaration";
    case 274: return "ImportClause";
    case 275: return "NamespaceImport";
    case 276: return "NamedImports";
    case 277: return "ImportSpecifier";
    case 278: return "ExportAssignment";
    case 279: return "ExportDeclaration";
    case 280: return "NamedExports";
    case 281: return "NamespaceExport";
    case 282: return "ExportSpecifier";
    case 283: return "MissingDeclaration";
    case 284: return "ExternalModuleReference";
    case 285: return "JsxElement";
    case 286: return "JsxSelfClosingElement";
    case 287: return "JsxOpeningElement";
    case 288: return "JsxClosingElement";
    case 289: return "JsxFragment";
    case 290: return "JsxOpeningFragment";
    case 291: return "JsxClosingFragment";
    case 292: return "JsxAttribute";
    case 293: return "JsxAttributes";
    case 294: return "JsxSpreadAttribute";
    case 295: return "JsxExpression";
    case 296: return "JsxNamespacedName";
    case 297: return "CaseClause";
    case 298: return "DefaultClause";
    case 299: return "HeritageClause";
    case 300: return "CatchClause";
    case 301: return "ImportAttributes";
    case 302: return "ImportAttribute";
    case 303: return "PropertyAssignment";
    case 304: return "ShorthandPropertyAssignment";
    case 305: return "SpreadAssignment";
    case 306: return "EnumMember";
    case 307: return "SourceFile";
    case 308: return "FirstJSDocNode";
    case 309: return "JSDocNameReference";
    case 310: return "JSDocAllType";
    case 311: return "JSDocNullableType";
    case 312: return "JSDocNonNullableType";
    case 313: return "JSDocOptionalType";
    case 314: return "JSDocVariadicType";
    case 315: return "JSDoc";
    case 316: return "JSDocText";
    case 317: return "JSDocTypeLiteral";
    case 318: return "JSDocSignature";
    case 319: return "JSDocLink";
    case 320: return "JSDocLinkCode";
    case 321: return "JSDocLinkPlain";
    case 322: return "FirstJSDocTagNode";
    case 323: return "JSDocAugmentsTag";
    case 324: return "JSDocImplementsTag";
    case 325: return "JSDocDeprecatedTag";
    case 326: return "JSDocPublicTag";
    case 327: return "JSDocPrivateTag";
    case 328: return "JSDocProtectedTag";
    case 329: return "JSDocReadonlyTag";
    case 330: return "JSDocOverrideTag";
    case 331: return "JSDocCallbackTag";
    case 332: return "JSDocOverloadTag";
    case 333: return "JSDocParameterTag";
    case 334: return "JSDocReturnTag";
    case 335: return "JSDocThisTag";
    case 336: return "JSDocTypeTag";
    case 337: return "JSDocTemplateTag";
    case 338: return "JSDocTypedefTag";
    case 339: return "JSDocSeeTag";
    case 340: return "JSDocPropertyTag";
    case 341: return "JSDocThrowsTag";
    case 342: return "JSDocSatisfiesTag";
    case 343: return "LastJSDocTagNode";
    case 344: return "SyntaxList";
    case 345: return "JSTypeAliasDeclaration";
    case 346: return "JSImportDeclaration";
    case 347: return "NotEmittedStatement";
    case 348: return "PartiallyEmittedExpression";
    case 349: return "SyntheticReferenceExpression";
    case 350: return "NotEmittedTypeElement";
    case 351: return "Count";
    default: return undefined;
  }
}

export enum TokenFlags {
    None = 0,
    PrecedingLineBreak = 1 << 0,
    PrecedingJSDocComment = 1 << 1,
    Unterminated = 1 << 2,
    ExtendedUnicodeEscape = 1 << 3,
    Scientific = 1 << 4,
    Octal = 1 << 5,
    HexSpecifier = 1 << 6,
    BinarySpecifier = 1 << 7,
    OctalSpecifier = 1 << 8,
    ContainsSeparator = 1 << 9,
    UnicodeEscape = 1 << 10,
    ContainsInvalidEscape = 1 << 11,
    HexEscape = 1 << 12,
    ContainsLeadingZero = 1 << 13,
    ContainsInvalidSeparator = 1 << 14,
    PrecedingJSDocLeadingAsterisks = 1 << 15,
    SingleQuote = 1 << 16,
    PrecedingJSDocWithDeprecated = 1 << 17,
    PrecedingJSDocWithSeeOrLink = 1 << 18,
    BinaryOrOctalSpecifier = BinarySpecifier | OctalSpecifier,
    WithSpecifier = HexSpecifier | BinaryOrOctalSpecifier,
    StringLiteralFlags = Unterminated | HexEscape | UnicodeEscape | ExtendedUnicodeEscape | ContainsInvalidEscape | SingleQuote,
    NumericLiteralFlags = Scientific | Octal | ContainsLeadingZero | WithSpecifier | ContainsSeparator | ContainsInvalidSeparator,
    TemplateLiteralLikeFlags = Unterminated | HexEscape | UnicodeEscape | ExtendedUnicodeEscape | ContainsInvalidEscape,
    RegularExpressionLiteralFlags = Unterminated,
    IsInvalid = Octal | ContainsLeadingZero | ContainsInvalidSeparator | ContainsInvalidEscape,
}

export enum DiagnosticCategory {
    Warning = 0,
    Error = 1,
    Suggestion = 2,
    Message = 3,
}

export enum ElementFlags {
    None = 0,
    Required = 1 << 0,
    Optional = 1 << 1,
    Rest = 1 << 2,
    Variadic = 1 << 3,
    Fixed = Required | Optional,
    Variable = Rest | Variadic,
    NonRequired = Optional | Rest | Variadic,
    NonRest = Required | Optional | Variadic,
}

export enum ModuleKind {
    None = 0,
    CommonJS = 1,
    /** @deprecated */
    AMD = 2,
    /** @deprecated */
    UMD = 3,
    /** @deprecated */
    System = 4,
    ES2015 = 5,
    ES2020 = 6,
    ES2022 = 7,
    ESNext = 99,
    Node16 = 100,
    Node18 = 101,
    Node20 = 102,
    NodeNext = 199,
    Preserve = 200,
}

/** Numeric lookup with the SDK's aliases and undefined for unknown values. */
export function moduleKindName(value: number): string | undefined {
  switch (value) {
    case 0: return "None";
    case 1: return "CommonJS";
    case 2: return "AMD";
    case 3: return "UMD";
    case 4: return "System";
    case 5: return "ES2015";
    case 6: return "ES2020";
    case 7: return "ES2022";
    case 99: return "ESNext";
    case 100: return "Node16";
    case 101: return "Node18";
    case 102: return "Node20";
    case 199: return "NodeNext";
    case 200: return "Preserve";
    default: return undefined;
  }
}

export enum NodeBuilderFlags {
    None = 0,
    NoTruncation = 1 << 0,
    WriteArrayAsGenericType = 1 << 1,
    GenerateNamesForShadowedTypeParams = 1 << 2,
    UseStructuralFallback = 1 << 3,
    ForbidIndexedAccessSymbolReferences = 1 << 4,
    WriteTypeArgumentsOfSignature = 1 << 5,
    UseFullyQualifiedType = 1 << 6,
    UseOnlyExternalAliasing = 1 << 7,
    SuppressAnyReturnType = 1 << 8,
    WriteTypeParametersInQualifiedName = 1 << 9,
    MultilineObjectLiterals = 1 << 10,
    WriteClassExpressionAsTypeLiteral = 1 << 11,
    UseTypeOfFunction = 1 << 12,
    OmitParameterModifiers = 1 << 13,
    UseAliasDefinedOutsideCurrentScope = 1 << 14,
    UseSingleQuotesForStringLiteralType = 1 << 28,
    NoTypeReduction = 1 << 29,
    UseInstantiationExpressions = 1 << 30,
    OmitThisParameter = 1 << 25,
    WriteCallStyleSignature = 1 << 27,
    AllowThisInObjectLiteral = 1 << 15,
    AllowQualifiedNameInPlaceOfIdentifier = 1 << 16,
    AllowAnonymousIdentifier = 1 << 17,
    AllowEmptyUnionOrIntersection = 1 << 18,
    AllowEmptyTuple = 1 << 19,
    AllowUniqueESSymbolType = 1 << 20,
    AllowEmptyIndexInfoType = 1 << 21,
    AllowNodeModulesRelativePaths = 1 << 26,
    IgnoreErrors = AllowThisInObjectLiteral | AllowQualifiedNameInPlaceOfIdentifier | AllowAnonymousIdentifier | AllowEmptyUnionOrIntersection | AllowEmptyTuple | AllowEmptyIndexInfoType | AllowNodeModulesRelativePaths,
    InObjectTypeLiteral = 1 << 22,
    InTypeAlias = 1 << 23,
    InInitialEntityName = 1 << 24,
}

export enum ObjectFlags {
    None = 0,
    Class = 1 << 0,
    Interface = 1 << 1,
    Reference = 1 << 2,
    Tuple = 1 << 3,
    Anonymous = 1 << 4,
    Mapped = 1 << 5,
    Instantiated = 1 << 6,
    ObjectLiteral = 1 << 7,
    EvolvingArray = 1 << 8,
    ObjectLiteralPatternWithComputedProperties = 1 << 9,
    ReverseMapped = 1 << 10,
    JsxAttributes = 1 << 11,
    JSLiteral = 1 << 12,
    FreshLiteral = 1 << 13,
    ArrayLiteral = 1 << 14,
    PrimitiveUnion = 1 << 15,
    ContainsWideningType = 1 << 16,
    ContainsObjectOrArrayLiteral = 1 << 17,
    NonInferrableType = 1 << 18,
    CouldContainTypeVariablesComputed = 1 << 19,
    CouldContainTypeVariables = 1 << 20,
    MembersResolved = 1 << 21,
    ClassOrInterface = Class | Interface,
    RequiresWidening = ContainsWideningType | ContainsObjectOrArrayLiteral,
    PropagatingFlags = ContainsWideningType | ContainsObjectOrArrayLiteral | NonInferrableType,
    InstantiatedMapped = Mapped | Instantiated,
    InstantiationExpressionType = 1 << 24,
    SingleSignatureType = 1 << 25,
    ObjectTypeKindMask = ClassOrInterface | Reference | Tuple | Anonymous | Mapped | ReverseMapped | EvolvingArray | InstantiationExpressionType | SingleSignatureType,
    ContainsSpread = 1 << 22,
    ObjectRestType = 1 << 23,
    IsClassInstanceClone = 1 << 26,
    IdenticalBaseTypeCalculated = 1 << 27,
    IdenticalBaseTypeExists = 1 << 28,
    FromTypeNode = 1 << 29,
    IsGenericTypeComputed = 1 << 22,
    IsGenericObjectType = 1 << 23,
    IsGenericIndexType = 1 << 24,
    IsGenericType = IsGenericObjectType | IsGenericIndexType,
    ContainsIntersections = 1 << 25,
    IsUnknownLikeUnionComputed = 1 << 26,
    IsUnknownLikeUnion = 1 << 27,
    IsUniformEnumComputed = 1 << 28,
    IsUniformEnum = 1 << 29,
    IsNeverIntersectionComputed = 1 << 25,
    IsNeverIntersection = 1 << 26,
    IsConstrainedTypeVariable = 1 << 27,
}

export enum SignatureFlags {
    None = 0,
    HasRestParameter = 1 << 0,
    HasLiteralTypes = 1 << 1,
    Construct = 1 << 2,
    Abstract = 1 << 3,
    IsInnerCallChain = 1 << 4,
    IsOuterCallChain = 1 << 5,
    IsUntypedSignatureInJSFile = 1 << 6,
    IsNonInferrable = 1 << 7,
    IsSignatureCandidateForOverloadFailure = 1 << 8,
    PropagatingFlags = HasRestParameter | HasLiteralTypes | Construct | Abstract | IsUntypedSignatureInJSFile | IsSignatureCandidateForOverloadFailure,
    CallChainFlags = IsInnerCallChain | IsOuterCallChain,
}

export enum SignatureKind {
    Call = 0,
    Construct = 1,
}

export enum SymbolFlags {
    None = 0,
    FunctionScopedVariable = 1 << 0,
    BlockScopedVariable = 1 << 1,
    Property = 1 << 2,
    EnumMember = 1 << 3,
    Function = 1 << 4,
    Class = 1 << 5,
    Interface = 1 << 6,
    ConstEnum = 1 << 7,
    RegularEnum = 1 << 8,
    ValueModule = 1 << 9,
    NamespaceModule = 1 << 10,
    TypeLiteral = 1 << 11,
    ObjectLiteral = 1 << 12,
    Method = 1 << 13,
    Constructor = 1 << 14,
    GetAccessor = 1 << 15,
    SetAccessor = 1 << 16,
    Signature = 1 << 17,
    TypeParameter = 1 << 18,
    TypeAlias = 1 << 19,
    ExportValue = 1 << 20,
    Alias = 1 << 21,
    Prototype = 1 << 22,
    ExportStar = 1 << 23,
    Optional = 1 << 24,
    Transient = 1 << 25,
    Assignment = 1 << 26,
    ModuleExports = 1 << 27,
    ConstEnumOnlyModule = 1 << 28,
    ReplaceableByMethod = 1 << 29,
    GlobalLookup = 1 << 30,
    NameProxy = 1 << 30,
    All = (1 << 30) - 1,
    Enum = RegularEnum | ConstEnum,
    Variable = FunctionScopedVariable | BlockScopedVariable,
    Value = Variable | Property | EnumMember | ObjectLiteral | Function | Class | Enum | ValueModule | Method | GetAccessor | SetAccessor,
    Type = Class | Interface | Enum | EnumMember | TypeLiteral | TypeParameter | TypeAlias,
    Namespace = ValueModule | NamespaceModule | Enum,
    Module = ValueModule | NamespaceModule,
    Accessor = GetAccessor | SetAccessor,
    FunctionScopedVariableExcludes = Value & ~FunctionScopedVariable,
    BlockScopedVariableExcludes = Value,
    ParameterExcludes = Value,
    PropertyExcludes = Value & ~(Property | Accessor),
    EnumMemberExcludes = Value | Type,
    FunctionExcludes = Value & ~(Function | ValueModule | Class),
    ClassExcludes = (Value | Type) & ~(ValueModule | Interface | Function),
    InterfaceExcludes = Type & ~(Interface | Class),
    RegularEnumExcludes = (Value | Type) & ~(RegularEnum | ValueModule),
    ConstEnumExcludes = (Value | Type) & ~ConstEnum,
    ValueModuleExcludes = Value & ~(Function | Class | RegularEnum | ValueModule),
    NamespaceModuleExcludes = None,
    MethodExcludes = Value & ~Method,
    GetAccessorExcludes = Value & ~(SetAccessor | Property),
    SetAccessorExcludes = Value & ~(GetAccessor | Property),
    AccessorExcludes = Value & ~Property,
    TypeParameterExcludes = Type & ~TypeParameter,
    TypeAliasExcludes = Type,
    AliasExcludes = Alias,
    ModuleMember = Variable | Function | Class | Interface | Enum | Module | TypeAlias | Alias,
    ExportHasLocal = Function | Class | Enum | ValueModule,
    BlockScoped = BlockScopedVariable | Class | Enum,
    PropertyOrAccessor = Property | Accessor,
    ClassMember = Method | Accessor | Property,
    ExportSupportsDefaultModifier = Class | Function | Interface,
    ExportDoesNotSupportDefaultModifier = ~ExportSupportsDefaultModifier,
    LateBindingContainer = Class | Interface | TypeLiteral | ObjectLiteral | Function,
}

export enum TypeFlags {
    None = 0,
    Any = 1 << 0,
    Unknown = 1 << 1,
    Undefined = 1 << 2,
    Null = 1 << 3,
    Void = 1 << 4,
    String = 1 << 5,
    Number = 1 << 6,
    BigInt = 1 << 7,
    Boolean = 1 << 8,
    ESSymbol = 1 << 9,
    StringLiteral = 1 << 10,
    NumberLiteral = 1 << 11,
    BigIntLiteral = 1 << 12,
    BooleanLiteral = 1 << 13,
    UniqueESSymbol = 1 << 14,
    EnumLiteral = 1 << 15,
    Enum = 1 << 16,
    NonPrimitive = 1 << 17,
    Never = 1 << 18,
    TypeParameter = 1 << 19,
    Object = 1 << 20,
    Index = 1 << 21,
    TemplateLiteral = 1 << 22,
    StringMapping = 1 << 23,
    Substitution = 1 << 24,
    IndexedAccess = 1 << 25,
    Conditional = 1 << 26,
    Union = 1 << 27,
    Intersection = 1 << 28,
    Reserved1 = 1 << 29,
    Reserved2 = 1 << 30,
    Reserved3 = 1 << 31,
    AnyOrUnknown = Any | Unknown,
    Nullable = Undefined | Null,
    Literal = StringLiteral | NumberLiteral | BigIntLiteral | BooleanLiteral,
    Unit = Enum | Literal | UniqueESSymbol | Nullable,
    Freshable = Enum | Literal,
    StringOrNumberLiteral = StringLiteral | NumberLiteral,
    StringOrNumberLiteralOrUnique = StringLiteral | NumberLiteral | UniqueESSymbol,
    DefinitelyFalsy = StringLiteral | NumberLiteral | BigIntLiteral | BooleanLiteral | Void | Undefined | Null,
    PossiblyFalsy = DefinitelyFalsy | String | Number | BigInt | Boolean,
    Intrinsic = Any | Unknown | String | Number | BigInt | ESSymbol | Void | Undefined | Null | Never | NonPrimitive,
    StringLike = String | StringLiteral | TemplateLiteral | StringMapping,
    NumberLike = Number | NumberLiteral | Enum,
    BigIntLike = BigInt | BigIntLiteral,
    BooleanLike = Boolean | BooleanLiteral,
    EnumLike = Enum | EnumLiteral,
    ESSymbolLike = ESSymbol | UniqueESSymbol,
    VoidLike = Void | Undefined,
    Primitive = StringLike | NumberLike | BigIntLike | BooleanLike | EnumLike | ESSymbolLike | VoidLike | Null,
    DefinitelyNonNullable = StringLike | NumberLike | BigIntLike | BooleanLike | EnumLike | ESSymbolLike | Object | NonPrimitive,
    DisjointDomains = NonPrimitive | StringLike | NumberLike | BigIntLike | BooleanLike | ESSymbolLike | VoidLike | Null,
    UnionOrIntersection = Union | Intersection,
    StructuredType = Object | Union | Intersection,
    TypeVariable = TypeParameter | IndexedAccess,
    InstantiableNonPrimitive = TypeVariable | Conditional | Substitution,
    InstantiablePrimitive = Index | TemplateLiteral | StringMapping,
    Instantiable = InstantiableNonPrimitive | InstantiablePrimitive,
    StructuredOrInstantiable = StructuredType | Instantiable,
    ObjectFlagsType = Any | Nullable | Never | Object | Union | Intersection,
    Simplifiable = IndexedAccess | Conditional | Index,
    Singleton = Any | Unknown | String | Number | Boolean | BigInt | ESSymbol | Void | Undefined | Null | Never | NonPrimitive,
    Narrowable = Any | Unknown | StructuredOrInstantiable | StringLike | NumberLike | BigIntLike | BooleanLike | ESSymbol | UniqueESSymbol | NonPrimitive,
    IncludesMask = Any | Unknown | Primitive | Never | Object | Union | Intersection | NonPrimitive | TemplateLiteral | StringMapping,
    IncludesMissingType = TypeParameter,
    IncludesNonWideningType = Index,
    IncludesWildcard = IndexedAccess,
    IncludesEmptyObject = Conditional,
    IncludesInstantiable = Substitution,
    IncludesConstrainedTypeVariable = Reserved1,
    IncludesError = Reserved2,
    NotPrimitiveUnion = Any | Unknown | Void | Never | Object | Intersection | IncludesInstantiable,
}

export enum TypeFormatFlags {
    None = 0,
    NoTruncation = 1 << 0,
    WriteArrayAsGenericType = 1 << 1,
    GenerateNamesForShadowedTypeParams = 1 << 2,
    UseStructuralFallback = 1 << 3,
    WriteTypeArgumentsOfSignature = 1 << 5,
    UseFullyQualifiedType = 1 << 6,
    SuppressAnyReturnType = 1 << 8,
    MultilineObjectLiterals = 1 << 10,
    WriteClassExpressionAsTypeLiteral = 1 << 11,
    UseTypeOfFunction = 1 << 12,
    OmitParameterModifiers = 1 << 13,
    UseAliasDefinedOutsideCurrentScope = 1 << 14,
    UseSingleQuotesForStringLiteralType = 1 << 28,
    NoTypeReduction = 1 << 29,
    UseInstantiationExpressions = 1 << 30,
    OmitThisParameter = 1 << 25,
    WriteCallStyleSignature = 1 << 27,
    AllowUniqueESSymbolType = 1 << 20,
    AddUndefined = 1 << 17,
    WriteArrowStyleSignature = 1 << 18,
    InArrayType = 1 << 19,
    InElementType = 1 << 21,
    InFirstTypeArgument = 1 << 22,
    InTypeAlias = 1 << 23,
    NodeBuilderFlagsMask = NoTruncation | WriteArrayAsGenericType | GenerateNamesForShadowedTypeParams | UseStructuralFallback | WriteTypeArgumentsOfSignature | UseFullyQualifiedType | SuppressAnyReturnType | MultilineObjectLiterals | WriteClassExpressionAsTypeLiteral | UseTypeOfFunction | OmitParameterModifiers | UseAliasDefinedOutsideCurrentScope | AllowUniqueESSymbolType | InTypeAlias | UseInstantiationExpressions | UseSingleQuotesForStringLiteralType | NoTypeReduction | OmitThisParameter,
}

export enum TypePredicateKind {
    This = 0,
    Identifier = 1,
    AssertsThis = 2,
    AssertsIdentifier = 3,
}

export enum ModuleResolutionKind {
    Unknown = 0,
    /** @deprecated */
    Classic = 1,
    /** @deprecated */
    Node10 = 2,
    Node16 = 3,
    NodeNext = 99,
    Bundler = 100,
}

/** Numeric lookup with the SDK's aliases and undefined for unknown values. */
export function moduleResolutionKindName(value: number): string | undefined {
  switch (value) {
    case 0: return "Unknown";
    case 1: return "Classic";
    case 2: return "Node10";
    case 3: return "Node16";
    case 99: return "NodeNext";
    case 100: return "Bundler";
    default: return undefined;
  }
}

export enum ModuleDetectionKind {
    None = 0,
    Auto = 1,
    Legacy = 2,
    Force = 3,
}

/** Numeric lookup with the SDK's aliases and undefined for unknown values. */
export function moduleDetectionKindName(value: number): string | undefined {
  switch (value) {
    case 0: return "None";
    case 1: return "Auto";
    case 2: return "Legacy";
    case 3: return "Force";
    default: return undefined;
  }
}

export enum OuterExpressionKinds {
    Parentheses = 1 << 0,
    TypeAssertions = 1 << 1,
    NonNullAssertions = 1 << 2,
    PartiallyEmittedExpressions = 1 << 3,
    ExpressionsWithTypeArguments = 1 << 4,
    Satisfies = 1 << 5,
    ExcludeJSDocTypeAssertion = 1 << 6,
    Assignments = 1 << 7,
    Comma = 1 << 8,
    Assertions = TypeAssertions | NonNullAssertions | Satisfies,
    All = Parentheses | Assertions | PartiallyEmittedExpressions | ExpressionsWithTypeArguments,
    AllExceptAssertionsOrExpressionsWithTypeArguments = All & ~Assertions & ~ExpressionsWithTypeArguments,
    ExpressionTypePassthrough = Parentheses | Assignments | Comma,
}

export enum LanguageVariant {
    Standard = 0,
    JSX = 1,
}

export enum JsxEmit {
    None = 0,
    Preserve = 1,
    React = 2,
    ReactNative = 3,
    ReactJSX = 4,
    ReactJSXDev = 5,
}

/** Numeric lookup with the SDK's aliases and undefined for unknown values. */
export function jsxEmitName(value: number): string | undefined {
  switch (value) {
    case 0: return "None";
    case 1: return "Preserve";
    case 2: return "React";
    case 3: return "ReactNative";
    case 4: return "ReactJSX";
    case 5: return "ReactJSXDev";
    default: return undefined;
  }
}
