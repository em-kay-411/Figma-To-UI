/**
 * Design System Component Metadata Extractor with Figma Matching
 * 
 * Integrates: Compodoc + Repo Context + LLM
 * Output: Robust JSON with Figma-matchable component metadata
 * 
 * Run: node generate-robust-json.js <src-path>
 * 
 * Prerequisites:
 * npm install typescript glob postcss postcss-scss openai @anthropic-ai/sdk
 * 
 * Environment:
 * export OPENAI_API_KEY=sk-...
 * or
 * export ANTHROPIC_API_KEY=sk-ant-...
 */

const ts = require('typescript');
const fs = require('fs');
const path = require('path');
const { glob } = require('glob');
const { execSync } = require('child_process');
const crypto = require('crypto');

// ============================================================================
// Configuration
// ============================================================================

const CONFIG = {
  // Paths
  srcPath: process.argv[2] || './src',
  outputFile: 'design-system-robust.json',
  tempDir: './.temp-extraction',
  cacheDir: './.cache-llm',

  // File patterns
  tsPattern: '**/*.ts',
  scssPattern: '**/*.scss',
  mdPattern: '**/*.md',
  excludePatterns: ['**/node_modules/**', '**/dist/**', '**/*.spec.ts', '**/*.d.ts'],

  // Compodoc
  useCompodoc: true,
  compodocConfig: {
    tsconfig: './tsconfig.json',
    exportFormat: 'json',
    disableSourceCode: true,
    disableGraph: true,
    disableCoverage: true
  },

  // LLM
  useLLM: true,
  llmProvider: 'openai', // 'openai' | 'anthropic'
  llmModel: 'gpt-4o-2024-08-06',
  llmBatchSize: 5,
  llmMaxTokens: 2000,
  llmCache: true,

  // Processing
  extractVisualProperties: true,
  generateExamples: true,
  inferFigmaProperties: true
};

// ============================================================================
// Utility Functions
// ============================================================================

function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function hashObject(obj) {
  return crypto.createHash('md5').update(JSON.stringify(obj)).digest('hex');
}

function log(level, message, data = null) {
  const timestamp = new Date().toISOString();
  const prefix = {
    info: 'ðŸ“Œ',
    success: 'âœ…',
    warn: 'âš ï¸',
    error: 'âŒ',
    step: 'ðŸ”¹'
  }[level] || 'â€¢';

  console.log(`${prefix} [${timestamp.split('T')[1].split('.')[0]}] ${message}`);
  if (data && process.env.DEBUG) {
    console.log(JSON.stringify(data, null, 2));
  }
}

// ============================================================================
// Stage 0: Run Compodoc
// ============================================================================

function runCompodoc() {
  if (!CONFIG.useCompodoc) {
    log('warn', 'Compodoc disabled, skipping');
    return null;
  }

  log('step', 'Running Compodoc to extract API metadata...');

  ensureDir(CONFIG.tempDir);

  const cmd = `npx compodoc -p ${CONFIG.compodocConfig.tsconfig} -e json -d ${CONFIG.tempDir} ${
    CONFIG.compodocConfig.disableSourceCode ? '--disableSourceCode' : ''
  } ${CONFIG.compodocConfig.disableGraph ? '--disableGraph' : ''} ${
    CONFIG.compodocConfig.disableCoverage ? '--disableCoverage' : ''
  }`;

  try {
    execSync(cmd, { stdio: 'pipe' });
    const compodocJsonPath = path.join(CONFIG.tempDir, 'documentation.json');

    if (fs.existsSync(compodocJsonPath)) {
      const data = JSON.parse(fs.readFileSync(compodocJsonPath, 'utf-8'));
      log('success', `Compodoc extracted ${data.components?.length || 0} components`);
      return data;
    }
  } catch (error) {
    log('warn', 'Compodoc execution failed, continuing with AST-only extraction');
    log('error', error.message);
  }

  return null;
}

// ============================================================================
// Stage 1: TypeScript AST Extraction
// ============================================================================

function extractComponentFromAST(sourceFile, filePath) {
  const components = [];

  function visit(node) {
    if (ts.isClassDeclaration(node) && node.modifiers) {
      const componentDecorator = getDecorator(node, 'Component');
      const directiveDecorator = getDecorator(node, 'Directive');

      if (componentDecorator || directiveDecorator) {
        const component = {
          kind: componentDecorator ? 'component' : 'directive',
          name: node.name?.text || 'Unnamed',
          displayName: (node.name?.text || '').replace(/(Component|Directive)$/, ''),
          filePath: filePath,

          // Metadata
          ...parseAngularDecorator(componentDecorator || directiveDecorator),

          // API
          inputs: extractInputs(node),
          outputs: extractOutputs(node),
          methods: extractMethods(node),
          properties: extractProperties(node),

          // JSDoc
          description: extractJsDocComment(node),
          tags: extractJsDocTags(node),

          // Source info
          source: {
            file: filePath,
            line: sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1,
            package: inferPackage(filePath),
            entrypoint: inferEntrypoint(filePath)
          }
        };

        components.push(component);
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return components;
}

function getDecorator(node, decoratorName) {
  if (!node.modifiers) return null;

  for (const modifier of node.modifiers) {
    if (ts.isDecorator(modifier)) {
      const expression = modifier.expression;
      if (ts.isCallExpression(expression)) {
        const decoratorIdentifier = expression.expression;
        if (ts.isIdentifier(decoratorIdentifier) && 
            decoratorIdentifier.text === decoratorName) {
          return modifier;
        }
      }
    }
  }
  return null;
}

function parseAngularDecorator(decorator) {
  const metadata = {
    selector: '',
    standalone: false,
    templateUrl: '',
    styleUrls: [],
    inputs: [],
    outputs: [],
    exportAs: '',
    host: {}
  };

  if (!ts.isDecorator(decorator) || !ts.isCallExpression(decorator.expression)) {
    return metadata;
  }

  const args = decorator.expression.arguments;
  if (args.length === 0) return metadata;

  const configObject = args[0];
  if (!ts.isObjectLiteralExpression(configObject)) return metadata;

  configObject.properties.forEach(prop => {
    if (!ts.isPropertyAssignment(prop)) return;

    const name = prop.name.getText();
    const value = prop.initializer;

    if (name === 'selector' && ts.isStringLiteral(value)) {
      metadata.selector = value.text;
    } else if (name === 'standalone') {
      metadata.standalone = value.kind === ts.SyntaxKind.TrueKeyword;
    } else if (name === 'templateUrl' && ts.isStringLiteral(value)) {
      metadata.templateUrl = value.text;
    } else if (name === 'styleUrls' && ts.isArrayLiteralExpression(value)) {
      metadata.styleUrls = value.elements
        .filter(ts.isStringLiteral)
        .map(el => el.text);
    } else if (name === 'exportAs' && ts.isStringLiteral(value)) {
      metadata.exportAs = value.text;
    } else if (name === 'host' && ts.isObjectLiteralExpression(value)) {
      value.properties.forEach(hostProp => {
        if (ts.isPropertyAssignment(hostProp)) {
          const key = hostProp.name.getText().replace(/['"]/g, '');
          const val = hostProp.initializer.getText().replace(/['"]/g, '');
          metadata.host[key] = val;
        }
      });
    }
  });

  return metadata;
}

function extractInputs(classNode) {
  const inputs = [];

  classNode.members.forEach(member => {
    if (!ts.isPropertyDeclaration(member)) return;

    const inputDecorator = getDecorator(member, 'Input');
    if (!inputDecorator) return;

    const name = member.name.getText();
    const type = member.type ? member.type.getText() : 'any';
    const required = !member.questionToken && !member.initializer;
    const defaultValue = member.initializer ? member.initializer.getText() : undefined;

    let alias = null;
    if (ts.isCallExpression(inputDecorator.expression) && 
        inputDecorator.expression.arguments.length > 0) {
      const arg = inputDecorator.expression.arguments[0];
      if (ts.isStringLiteral(arg)) {
        alias = arg.text;
      }
    }

    inputs.push({
      name: alias || name,
      propertyName: name,
      type,
      default: defaultValue,
      required,
      description: extractJsDocComment(member),
      acceptedValues: extractUnionValues(type)
    });
  });

  return inputs;
}

function extractOutputs(classNode) {
  const outputs = [];

  classNode.members.forEach(member => {
    if (!ts.isPropertyDeclaration(member)) return;

    const outputDecorator = getDecorator(member, 'Output');
    if (!outputDecorator) return;

    const name = member.name.getText();
    const type = member.type ? member.type.getText() : 'EventEmitter<any>';

    outputs.push({
      name,
      type,
      payloadType: extractEventPayload(type),
      description: extractJsDocComment(member)
    });
  });

  return outputs;
}

function extractMethods(classNode) {
  const methods = [];

  classNode.members.forEach(member => {
    if (!ts.isMethodDeclaration(member)) return;
    if (member.name?.getText() === 'constructor') return;

    const isPrivate = member.modifiers?.some(m => 
      m.kind === ts.SyntaxKind.PrivateKeyword || 
      m.kind === ts.SyntaxKind.ProtectedKeyword
    );

    if (isPrivate) return;

    const name = member.name.getText();
    const returnType = member.type ? member.type.getText() : 'void';
    const parameters = member.parameters.map(param => ({
      name: param.name.getText(),
      type: param.type ? param.type.getText() : 'any',
      optional: !!param.questionToken,
      defaultValue: param.initializer ? param.initializer.getText() : undefined
    }));

    methods.push({
      name,
      signature: `${name}(${parameters.map(p => 
        `${p.name}${p.optional ? '?' : ''}: ${p.type}`
      ).join(', ')}): ${returnType}`,
      returnType,
      parameters,
      description: extractJsDocComment(member)
    });
  });

  return methods;
}

function extractProperties(classNode) {
  const properties = [];

  classNode.members.forEach(member => {
    if (!ts.isPropertyDeclaration(member)) return;
    if (getDecorator(member, 'Input') || getDecorator(member, 'Output')) return;

    const isPrivate = member.modifiers?.some(m => 
      m.kind === ts.SyntaxKind.PrivateKeyword || 
      m.kind === ts.SyntaxKind.ProtectedKeyword
    );

    if (isPrivate) return;

    properties.push({
      name: member.name.getText(),
      type: member.type ? member.type.getText() : 'any',
      description: extractJsDocComment(member)
    });
  });

  return properties;
}

function extractJsDocComment(node) {
  const jsDocComments = ts.getJSDocCommentsAndTags(node);
  let description = '';

  jsDocComments.forEach(comment => {
    if (ts.isJSDoc(comment) && comment.comment) {
      description = typeof comment.comment === 'string' 
        ? comment.comment 
        : comment.comment.map(c => c.text || '').join('');
    }
  });

  return description.trim();
}

function extractJsDocTags(node) {
  const tags = [];
  const jsDocTags = ts.getJSDocTags(node);

  jsDocTags.forEach(tag => {
    if (tag.tagName) {
      tags.push(tag.tagName.text);
    }
  });

  return tags;
}

function extractUnionValues(typeText) {
  if (!typeText) return null;
  const unionMatch = typeText.match(/['"]([^'"]+)['"]/g);
  if (unionMatch) {
    return unionMatch.map(v => v.replace(/['"]/g, ''));
  }
  return null;
}

function extractEventPayload(typeText) {
  const match = typeText.match(/EventEmitter<(.+)>/);
  return match ? match[1] : 'any';
}

function inferPackage(filePath) {
  const match = filePath.match(/src\/(\w+)\//);
  return match ? `@angular/${match[1]}` : '@angular/unknown';
}

function inferEntrypoint(filePath) {
  const match = filePath.match(/src\/\w+\/([^\/]+)\//);
  return match ? match[1] : 'unknown';
}

// ============================================================================
// Stage 2: SCSS Visual Properties Extraction
// ============================================================================

function extractVisualProperties(scssPath, componentName) {
  if (!CONFIG.extractVisualProperties || !fs.existsSync(scssPath)) {
    return null;
  }
  log('info', `Extracting visual properties from SCSS for ${componentName}`);
  const scssContent = fs.readFileSync(scssPath, 'utf-8');
  log('info', `SCSS Content Length: ${scssContent.length} characters`);
  const visual = {
    colors: extractColors(scssContent),
    typography: extractTypography(scssContent),
    spacing: extractSpacing(scssContent),
    sizing: extractSizing(scssContent),
    borders: extractBorders(scssContent),
    shadows: extractShadows(scssContent),
    variants: extractVariantsFromSCSS(scssContent),
    cssVariables: extractCSSVariables(scssContent),
    cssClasses: extractCSSClasses(scssContent)
  };

  return visual;
}

function extractColors(scss) {
  const colors = [];
  const colorPattern = /color:\s*([^;]+);|background(?:-color)?:\s*([^;]+);/g;
  let match;

  while ((match = colorPattern.exec(scss)) !== null) {
    const value = (match[1] || match[2]).trim();
    if (value && !colors.includes(value)) {
      colors.push(value);
    }
  }
  console.log(colors)
  return colors;
}

function extractTypography(scss) {
  const typo = {};

  const fontSizeMatch = scss.match(/font-size:\s*([^;]+);/);
  if (fontSizeMatch) typo.fontSize = fontSizeMatch[1].trim();

  const fontWeightMatch = scss.match(/font-weight:\s*([^;]+);/);
  if (fontWeightMatch) typo.fontWeight = fontWeightMatch[1].trim();

  const lineHeightMatch = scss.match(/line-height:\s*([^;]+);/);
  if (lineHeightMatch) typo.lineHeight = lineHeightMatch[1].trim();

  const letterSpacingMatch = scss.match(/letter-spacing:\s*([^;]+);/);
  if (letterSpacingMatch) typo.letterSpacing = letterSpacingMatch[1].trim();

  return Object.keys(typo).length > 0 ? typo : null;
}

function extractSpacing(scss) {
  const spacing = {};

  const paddingMatch = scss.match(/padding:\s*([^;]+);/);
  if (paddingMatch) spacing.padding = paddingMatch[1].trim();

  const marginMatch = scss.match(/margin:\s*([^;]+);/);
  if (marginMatch) spacing.margin = marginMatch[1].trim();

  const gapMatch = scss.match(/gap:\s*([^;]+);/);
  if (gapMatch) spacing.gap = gapMatch[1].trim();

  return Object.keys(spacing).length > 0 ? spacing : null;
}

function extractSizing(scss) {
  const sizing = {};

  const widthMatch = scss.match(/(?:^|\s)width:\s*([^;]+);/m);
  if (widthMatch) sizing.width = widthMatch[1].trim();

  const heightMatch = scss.match(/(?:^|\s)height:\s*([^;]+);/m);
  if (heightMatch) sizing.height = heightMatch[1].trim();

  const minWidthMatch = scss.match(/min-width:\s*([^;]+);/);
  if (minWidthMatch) sizing.minWidth = minWidthMatch[1].trim();

  const maxWidthMatch = scss.match(/max-width:\s*([^;]+);/);
  if (maxWidthMatch) sizing.maxWidth = maxWidthMatch[1].trim();

  return Object.keys(sizing).length > 0 ? sizing : null;
}

function extractBorders(scss) {
  const borders = {};

  const borderMatch = scss.match(/border:\s*([^;]+);/);
  if (borderMatch) borders.border = borderMatch[1].trim();

  const borderRadiusMatch = scss.match(/border-radius:\s*([^;]+);/);
  if (borderRadiusMatch) borders.borderRadius = borderRadiusMatch[1].trim();

  return Object.keys(borders).length > 0 ? borders : null;
}

function extractShadows(scss) {
  const shadows = [];
  const shadowPattern = /box-shadow:\s*([^;]+);/g;
  let match;

  while ((match = shadowPattern.exec(scss)) !== null) {
    shadows.push(match[1].trim());
  }

  return shadows.length > 0 ? shadows : null;
}

function extractVariantsFromSCSS(scss) {
  const variants = [];
  const variantPatterns = [
    /\.([\w-]+)-(primary|secondary|tertiary|success|warning|danger|error|info)/g,
    /\.([\w-]+)-(outlined|filled|text|raised|flat|stroked)/g,
    /\.([\w-]+)-(small|medium|large|sm|md|lg|xs|xl)/g
  ];

  const seen = new Set();

  for (const pattern of variantPatterns) {
    let match;
    while ((match = pattern.exec(scss)) !== null) {
      const variantName = match[2];
      if (!seen.has(variantName)) {
        seen.add(variantName);
        variants.push({
          name: variantName,
          type: inferVariantType(variantName),
          cssClass: match[0].substring(1)
        });
      }
    }
  }

  return variants;
}

function inferVariantType(name) {
  if (['primary', 'secondary', 'tertiary', 'success', 'warning', 'danger', 'error', 'info'].includes(name)) {
    return 'color';
  }
  if (['outlined', 'filled', 'text', 'raised', 'flat', 'stroked'].includes(name)) {
    return 'style';
  }
  if (['small', 'medium', 'large', 'sm', 'md', 'lg', 'xs', 'xl'].includes(name)) {
    return 'size';
  }
  return 'other';
}

function extractCSSVariables(scss) {
  const vars = [];
  const varPattern = /--([\w-]+):\s*([^;]+);/g;
  let match;

  while ((match = varPattern.exec(scss)) !== null) {
    vars.push({
      name: `--${match[1]}`,
      default: match[2].trim()
    });
  }

  return vars;
}

function extractCSSClasses(scss) {
  const classes = [];
  const classPattern = /\.([\w-]+)(?:\s|{|,|:)/g;
  let match;

  const seen = new Set();
  while ((match = classPattern.exec(scss)) !== null) {
    const className = match[1];
    if (!seen.has(className)) {
      seen.add(className);
      classes.push(className);
    }
  }

  return classes;
}

// ============================================================================
// Stage 3: Companion Markdown Extraction
// ============================================================================

function extractMarkdownContent(mdPath) {
  if (!fs.existsSync(mdPath)) return null;

  const content = fs.readFileSync(mdPath, 'utf-8');

  return {
    raw: content,
    overview: extractSection(content, 'Overview'),
    usage: extractSection(content, 'Usage'),
    examples: extractCodeBlocks(content),
    accessibility: extractSection(content, 'Accessibility')
  };
}

function extractSection(markdown, heading) {
  const regex = new RegExp(`##\s+${heading}\s*\n([\s\S]*?)(?=\n##|$)`, 'i');
  const match = markdown.match(regex);
  return match ? match[1].trim() : null;
}

function extractCodeBlocks(markdown) {
  const codeBlockPattern = /```(\w+)?\n([\s\S]*?)```/g;
  const blocks = [];
  let match;

  while ((match = codeBlockPattern.exec(markdown)) !== null) {
    blocks.push({
      language: match[1] || 'text',
      code: match[2].trim()
    });
  }

  return blocks;
}

// ============================================================================
// Stage 4: LLM Enrichment
// ============================================================================

async function enrichWithLLM(component, visualProps, markdownContent) {
  if (!CONFIG.useLLM) return null;

  // Check cache
  const cacheKey = hashObject({
    name: component.name,
    inputs: component.inputs,
    outputs: component.outputs,
    visual: visualProps
  });

  const cachePath = path.join(CONFIG.cacheDir, `${cacheKey}.json`);

  if (CONFIG.llmCache && fs.existsSync(cachePath)) {
    log('info', `Using cached LLM result for ${component.name}`);
    return JSON.parse(fs.readFileSync(cachePath, 'utf-8'));
  }

  // Prepare prompt
  const context = {
    component: {
      name: component.name,
      displayName: component.displayName,
      selector: component.selector,
      description: component.description || '',
      inputs: component.inputs.map(i => ({
        name: i.name,
        type: i.type,
        required: i.required,
        default: i.default
      })),
      outputs: component.outputs.map(o => ({
        name: o.name,
        type: o.payloadType
      })),
      methods: component.methods.map(m => m.signature)
    },
    visual: visualProps,
    docs: markdownContent
  };

  const enrichmentSchema = {
    type: "object",
    properties: {
      summary: {
        type: "string",
        description: "One-paragraph component description (2-3 sentences)"
      },
      whenToUse: {
        type: "array",
        items: { type: "string" },
        description: "List of use cases (3-5 items)"
      },
      whenNotToUse: {
        type: "array",
        items: { type: "string" },
        description: "List of anti-patterns (2-4 items)"
      },
      dos: {
        type: "array",
        items: { type: "string" },
        description: "Best practices (3-5 items)"
      },
      donts: {
        type: "array",
        items: { type: "string" },
        description: "Things to avoid (3-5 items)"
      },
      a11yNotes: {
        type: "array",
        items: { type: "string" },
        description: "Accessibility considerations"
      },
      figmaMapping: {
        type: "object",
        description: "Figma component matching properties",
        properties: {
          componentType: {
            type: "string",
            description: "Figma component type (Button, Input, Card, etc.)"
          },
          visualSignature: {
            type: "object",
            properties: {
              shape: { type: "string" },
              hasIcon: { type: "boolean" },
              hasText: { type: "boolean" },
              layoutType: { type: "string" }
            }
          },
          variantProperties: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                values: { type: "array", items: { type: "string" } }
              }
            }
          }
        }
      },
      examples: {
        type: "array",
        items: {
          type: "object",
          properties: {
            title: { type: "string" },
            code: { type: "string" },
            description: { type: "string" }
          }
        },
        description: "Usage examples (2-4 examples)"
      }
    },
    required: ["summary", "whenToUse", "whenNotToUse", "dos", "donts", "a11yNotes", "figmaMapping", "examples"],
    additionalProperties: false
  };

  try {
    let enrichment;

    if (CONFIG.llmProvider === 'openai') {
      enrichment = await callOpenAI(context, enrichmentSchema);
    } else if (CONFIG.llmProvider === 'anthropic') {
      enrichment = await callAnthropic(context, enrichmentSchema);
    } else {
      throw new Error(`Unsupported LLM provider: ${CONFIG.llmProvider}`);
    }

    // Cache result
    ensureDir(CONFIG.cacheDir);
    fs.writeFileSync(cachePath, JSON.stringify(enrichment, null, 2));

    return enrichment;

  } catch (error) {
    log('error', `LLM enrichment failed for ${component.name}: ${error.message}`);
    return null;
  }
}

async function callOpenAI(context, schema) {
  const OpenAI = require('openai');
  const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

  const response = await client.chat.completions.create({
    model: CONFIG.llmModel,
    messages: [
      {
        role: "system",
        content: `You are a senior technical writer for an Angular design system and a Figma design expert. 
Generate accurate, concise documentation. Never invent inputs/outputs not in the provided context.
For Figma mapping, analyze the visual properties and component structure to determine how this Angular component maps to Figma components.`
      },
      {
        role: "user",
        content: `Generate enrichment for this component:\n${JSON.stringify(context, null, 2)}`
      }
    ],
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "component_enrichment",
        schema: schema,
        strict: true
      }
    },
    max_tokens: CONFIG.llmMaxTokens
  });

  return JSON.parse(response.choices[0].message.content);
}

async function callAnthropic(context, schema) {
  const Anthropic = require('@anthropic-ai/sdk');
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

  const response = await client.messages.create({
    model: 'claude-3-5-sonnet-20241022',
    max_tokens: CONFIG.llmMaxTokens,
    messages: [
      {
        role: "user",
        content: `You are a senior technical writer for an Angular design system and a Figma design expert.
Generate enrichment JSON for this component (must match schema exactly):\n${JSON.stringify(context, null, 2)}\n\nSchema: ${JSON.stringify(schema)}`
      }
    ]
  });

  const textContent = response.content.find(c => c.type === 'text');
  return JSON.parse(textContent.text);
}

// ============================================================================
// Stage 5: Component Discovery & Processing
// ============================================================================

async function discoverAndProcessComponents() {
  log('step', `Scanning ${CONFIG.srcPath} for components...`);

  const tsFiles = await glob(CONFIG.tsPattern, {
    cwd: CONFIG.srcPath,
    ignore: CONFIG.excludePatterns,
    absolute: true
  });

  log('info', `Found ${tsFiles.length} TypeScript files`);

  const allComponents = [];
  const warnings = [];

  for (const filePath of tsFiles) {
    try {
      const sourceCode = fs.readFileSync(filePath, 'utf-8');
      const sourceFile = ts.createSourceFile(
        filePath,
        sourceCode,
        ts.ScriptTarget.Latest,
        true
      );

      const components = extractComponentFromAST(sourceFile, filePath);

      for (const component of components) {
        log('info', `Processing: ${component.name}`);

        // Extract visual properties from SCSS
        const scssPath = filePath.replace(/\.ts$/, '.scss');
        log('info', `SCSS Path: ${scssPath}`);
        const visualProps = extractVisualProperties(scssPath, component.name);

        // Extract markdown docs
        const mdPath = filePath.replace(/\.ts$/, '.md');
        const markdownContent = extractMarkdownContent(mdPath);

        // LLM enrichment
        let enrichment = null;
        if (CONFIG.useLLM) {
          enrichment = await enrichWithLLM(component, visualProps, markdownContent);
        }

        // Merge everything
        const finalComponent = mergeComponentData(
          component,
          visualProps,
          markdownContent,
          enrichment,
          warnings
        );

        allComponents.push(finalComponent);
      }

    } catch (error) {
      log('warn', `Error processing ${filePath}: ${error.message}`);
      warnings.push({
        file: filePath,
        error: error.message
      });
    }
  }

  return { components: allComponents, warnings };
}

// ============================================================================
// Stage 6: Merge & Final JSON Generation
// ============================================================================

function mergeComponentData(component, visual, markdown, enrichment, warnings) {
  const merged = {
    id: `${component.source.package}/${component.source.entrypoint}/${component.name}`,
    kind: component.kind,
    name: component.name,
    displayName: component.displayName,
    status: "stable",

    docs: {
      summary: enrichment?.summary || component.description || inferDescription(component),
      usage: {
        whenToUse: enrichment?.whenToUse || [],
        whenNotToUse: enrichment?.whenNotToUse || [],
        dos: enrichment?.dos || [],
        donts: enrichment?.donts || []
      },
      a11yNotes: enrichment?.a11yNotes || [],
      provenance: {
        summary: enrichment ? "llm" : (component.description ? "jsdoc" : "inferred"),
        usage: enrichment ? "llm" : "none"
      }
    },

    source: {
      package: component.source.package,
      entrypoint: component.source.entrypoint,
      selector: component.selector,
      standalone: component.standalone,
      files: {
        ts: component.filePath,
        scss: component.filePath.replace(/\.ts$/, '.scss'),
        html: component.templateUrl || null
      }
    },

    api: {
      inputs: component.inputs,
      outputs: component.outputs,
      methods: component.methods,
      properties: component.properties,
      hostBindings: component.host || {}
    },

    visual: visual || {},

    variants: visual?.variants || [],

    examples: enrichment?.examples || [],

    figmaMapping: enrichment?.figmaMapping || inferFigmaMapping(component, visual),

    quality: {
      hasDescription: !!component.description,
      hasVisualProps: !!visual,
      hasExamples: !!(enrichment?.examples?.length > 0),
      enriched: !!enrichment,
      warnings: []
    }
  };

  // Add warnings
  if (!component.description) {
    merged.quality.warnings.push({
      code: "MISSING_JSDOC",
      message: "No JSDoc description found",
      severity: "info"
    });
  }

  if (!visual) {
    merged.quality.warnings.push({
      code: "NO_VISUAL_PROPS",
      message: "No SCSS file found or no visual properties extracted",
      severity: "warn"
    });
  }

  return merged;
}

function inferDescription(component) {
  return `${component.displayName} component`;
}

function inferFigmaMapping(component, visual) {
  const name = component.name.toLowerCase();

  let componentType = "Unknown";
  if (name.includes('button')) componentType = "Button";
  else if (name.includes('input')) componentType = "Input";
  else if (name.includes('card')) componentType = "Card";
  else if (name.includes('dialog') || name.includes('modal')) componentType = "Modal";
  else if (name.includes('tab')) componentType = "Tabs";
  else if (name.includes('select')) componentType = "Dropdown";
  else if (name.includes('checkbox')) componentType = "Checkbox";
  else if (name.includes('radio')) componentType = "Radio";

  return {
    componentType,
    visualSignature: {
      shape: visual?.borders?.borderRadius ? "rounded" : "rectangular",
      hasIcon: false,
      hasText: true,
      layoutType: "inline"
    },
    variantProperties: (visual?.variants || []).reduce((acc, v) => {
      const existing = acc.find(a => a.name === v.type);
      if (existing) {
        existing.values.push(v.name);
      } else {
        acc.push({ name: v.type, values: [v.name] });
      }
      return acc;
    }, [])
  };
}

// ============================================================================
// Main Execution
// ============================================================================

async function main() {
  console.log('â•‘  Design System Robust JSON Generator                         â•‘');
  console.log('â•‘  Compodoc + Repo Context + LLM + Figma Mapping               â•‘');
  console.log('\n');
  const startTime = Date.now();
    console.log('here2')
  // Stage 0: Run Compodoc (optional, for now we skip and use AST only)
  // const compodocData = runCompodoc();

  // Stage 1-5: Discover and process all components
  const { components, warnings } = await discoverAndProcessComponents();

  // Stage 6: Generate final JSON
  const output = {
    schemaVersion: "1.0.0",
    generatedAt: new Date().toISOString(),
    generator: {
      tooling: {
        compodoc: { enabled: CONFIG.useCompodoc },
        llm: {
          enabled: CONFIG.useLLM,
          provider: CONFIG.llmProvider,
          model: CONFIG.llmModel
        }
      },
      srcPath: CONFIG.srcPath,
      warnings: warnings
    },
    totalComponents: components.length,
    components: components
  };

  // Write output
  fs.writeFileSync(
    CONFIG.outputFile,
    JSON.stringify(output, null, 2),
    'utf-8'
  );

  const duration = ((Date.now() - startTime) / 1000).toFixed(2);

  log('success', `Generated ${components.length} components in ${duration}s`);
  log('success', `Output written to: ${CONFIG.outputFile}`);

  // Summary
  const enrichedCount = components.filter(c => c.quality.enriched).length;
  const withVisual = components.filter(c => c.quality.hasVisualProps).length;

  console.log('\nðŸ“Š Summary:');
  console.log(`   Total components: ${components.length}`);
  console.log(`   LLM enriched: ${enrichedCount}`);
  console.log(`   With visual props: ${withVisual}`);
  console.log(`   Warnings: ${warnings.length}`);

  if (warnings.length > 0) {
    console.log('\nâš ï¸  Warnings:');
    warnings.slice(0, 5).forEach(w => {
      console.log(`   ${w.file}: ${w.error}`);
    });
    if (warnings.length > 5) {
      console.log(`   ... and ${warnings.length - 5} more`);
    }
  }
}

// Run
if (!fs.existsSync(CONFIG.srcPath)) {
  console.error(`âŒ Source path not found: ${CONFIG.srcPath}`);
  console.log('\nUsage: node generate-robust-json.js <path-to-src>');
  process.exit(1);
}

main().catch(error => {
  log('error', 'Fatal error:', error);
  process.exit(1);
});