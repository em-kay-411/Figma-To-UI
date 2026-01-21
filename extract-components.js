const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const OpenAI = require('openai');

// Configuration
const CONFIG = {
  ANGULAR_MATERIAL_PATH: '../components/src/material', // Adjust to your repo structure
  OUTPUT_FILE: './design-system-documentation.json',
  COMPODOC_OUTPUT: './documentation',
  OPENAI_API_KEY: process.env.OPENAI_API_KEY, // Set your API key
  MODEL: 'gpt-4-turbo-preview' // or 'gpt-3.5-turbo' for faster/cheaper
};

const openai = new OpenAI({
  apiKey: CONFIG.OPENAI_API_KEY
});

// Step 1: Run Compodoc to generate JSON documentation
function runCompodoc() {
  console.log('Running Compodoc to generate documentation...');
  try {
    execSync(
      `npx @compodoc/compodoc -p ../components/tsconfig.json -e json -d ${CONFIG.COMPODOC_OUTPUT} --disablePrivate --disableInternal`,
      { stdio: 'inherit' }
    );
    console.log('✓ Compodoc documentation generated');
  } catch (error) {
    console.error('Error running Compodoc:', error.message);
    throw error;
  }
}

// Step 2: Parse Compodoc JSON output
function parseCompodocOutput() {
  const documentationPath = path.join(CONFIG.COMPODOC_OUTPUT, 'documentation.json');
  if (!fs.existsSync(documentationPath)) {
    throw new Error('Compodoc documentation.json not found');
  }
  return JSON.parse(fs.readFileSync(documentationPath, 'utf-8'));
}

// Step 3: Extract CSS classes and variants from component files
function extractCSSMetadata(componentPath) {
  const cssClasses = new Set();
  const variants = new Set();
  const sizes = new Set();
  
  try {
    // Read TypeScript component file
    const tsContent = fs.readFileSync(componentPath, 'utf-8');
    
    // Extract CSS classes from host bindings and class properties
    const classMatches = tsContent.matchAll(/class['"]\s*:\s*['"]([^'"]+)['"]/g);
    for (const match of classMatches) {
      cssClasses.add(match[1]);
    }
    
    // Extract from HostBinding decorators
    const hostBindingMatches = tsContent.matchAll(/@HostBinding\(['"]class\.([^'"]+)['"]\)/g);
    for (const match of hostBindingMatches) {
      cssClasses.add(match[1]);
    }
    
    // Extract variants (color, appearance, etc.)
    const variantMatches = tsContent.matchAll(/@Input\(\)\s+(color|appearance|variant):\s*([^;]+);/g);
    for (const match of variantMatches) {
      const variantType = match[1];
      const variantValues = match[2].match(/'([^']+)'/g);
      if (variantValues) {
        variantValues.forEach(v => variants.add(v.replace(/'/g, '')));
      }
    }
    
    // Extract sizes
    const sizeMatches = tsContent.matchAll(/@Input\(\)\s+size:\s*([^;]+);/g);
    for (const match of sizeMatches) {
      const sizeValues = match[1].match(/'([^']+)'/g);
      if (sizeValues) {
        sizeValues.forEach(s => sizes.add(s.replace(/'/g, '')));
      }
    }
    
    // Read associated SCSS files
    const scssPath = componentPath.replace('.ts', '.scss');
    if (fs.existsSync(scssPath)) {
      const scssContent = fs.readFileSync(scssPath, 'utf-8');
      
      // Extract class names from SCSS
      const scssClassMatches = scssContent.matchAll(/\.([a-zA-Z0-9_-]+)\s*{/g);
      for (const match of scssClassMatches) {
        cssClasses.add(match[1]);
      }
    }
  } catch (error) {
    console.warn(`Warning: Could not extract CSS metadata from ${componentPath}:`, error.message);
  }
  
  return {
    cssClasses: Array.from(cssClasses),
    variants: Array.from(variants),
    sizes: Array.from(sizes)
  };
}

// Step 4: Use LLM to generate descriptions
async function generateDescriptionWithLLM(itemType, itemName, metadata) {
  const prompt = `Generate a concise, technical description (2-3 sentences) for this Angular Material ${itemType}:

Name: ${itemName}
Type: ${itemType}
Meta ${JSON.stringify(metadata, null, 2)}

Provide only the description, no additional text.`;

  try {
    const response = await openai.chat.completions.create({
      model: CONFIG.MODEL,
      messages: [
        {
          role: 'system',
          content: 'You are a technical documentation expert for Angular Material UI components. Generate clear, concise descriptions.'
        },
        {
          role: 'user',
          content: prompt
        }
      ],
      max_tokens: 150,
      temperature: 0.3
    });
    
    return response.choices[0].message.content.trim();
  } catch (error) {
    console.warn(`Warning: Could not generate LLM description for ${itemName}:`, error.message);
    return `${itemType} in Angular Material: ${itemName}`;
  }
}

// Step 5: Process components and create comprehensive JSON
async function processComponents(compodocData) {
  const components = [];
  const totalComponents = compodocData.components?.length || 0;
  let processed = 0;
  
  console.log(`\nProcessing ${totalComponents} components...`);
  
  for (const component of compodocData.components || []) {
    processed++;
    console.log(`[${processed}/${totalComponents}] Processing: ${component.name}`);
    
    // Extract CSS metadata
    const cssMetadata = extractCSSMetadata(component.file);
    
    // Generate component description with LLM
    const componentDescription = await generateDescriptionWithLLM(
      'component',
      component.name,
      {
        selector: component.selector,
        inputs: component.inputsClass?.map(i => i.name),
        outputs: component.outputsClass?.map(o => o.name)
      }
    );
    
    // Process inputs with LLM descriptions
    const inputs = [];
    for (const input of component.inputsClass || []) {
      const description = await generateDescriptionWithLLM('input', input.name, {
        type: input.type,
        defaultValue: input.defaultValue,
        decorators: input.decorators
      });
      
      inputs.push({
        name: input.name,
        type: input.type,
        defaultValue: input.defaultValue,
        description,
        required: !input.optional,
        line: input.line
      });
    }
    
    // Process outputs with LLM descriptions
    const outputs = [];
    for (const output of component.outputsClass || []) {
      const description = await generateDescriptionWithLLM('output', output.name, {
        type: output.type
      });
      
      outputs.push({
        name: output.name,
        type: output.type,
        description,
        line: output.line
      });
    }
    
    // Process methods with LLM descriptions
    const methods = [];
    for (const method of component.methodsClass || []) {
      const description = await generateDescriptionWithLLM('method', method.name, {
        returnType: method.returnType,
        parameters: method.args,
        modifiers: method.modifierKind
      });
      
      methods.push({
        name: method.name,
        description,
        returnType: method.returnType,
        parameters: method.args?.map(arg => ({
          name: arg.name,
          type: arg.type,
          optional: arg.optional
        })) || [],
        modifiers: method.modifierKind,
        line: method.line
      });
    }
    
    // Process properties
    const properties = [];
    for (const prop of component.propertiesClass || []) {
      const description = await generateDescriptionWithLLM('property', prop.name, {
        type: prop.type,
        defaultValue: prop.defaultValue,
        modifiers: prop.modifierKind
      });
      
      properties.push({
        name: prop.name,
        type: prop.type,
        defaultValue: prop.defaultValue,
        description,
        modifiers: prop.modifierKind,
        line: prop.line
      });
    }
    
    // Generate descriptions for CSS classes
    const cssClassesWithDescriptions = [];
    for (const cssClass of cssMetadata.cssClasses) {
      const description = await generateDescriptionWithLLM('CSS class', cssClass, {
        component: component.name
      });
      cssClassesWithDescriptions.push({
        name: cssClass,
        description
      });
    }
    
    // Generate descriptions for variants
    const variantsWithDescriptions = [];
    for (const variant of cssMetadata.variants) {
      const description = await generateDescriptionWithLLM('variant', variant, {
        component: component.name
      });
      variantsWithDescriptions.push({
        name: variant,
        description
      });
    }
    
    // Generate descriptions for sizes
    const sizesWithDescriptions = [];
    for (const size of cssMetadata.sizes) {
      const description = await generateDescriptionWithLLM('size option', size, {
        component: component.name
      });
      sizesWithDescriptions.push({
        name: size,
        description
      });
    }
    
    // Determine category based on name/selector
    const category = determineCategory(component.name, component.selector);
    
    // Build comprehensive component documentation
    components.push({
      name: component.name,
      displayName: convertToDisplayName(component.name),
      description: componentDescription,
      category,
      selector: component.selector,
      file: component.file,
      
      // Metadata
      inputs,
      outputs,
      properties,
      methods,
      
      // Styling and variants
      variants: variantsWithDescriptions,
      cssClasses: cssClassesWithDescriptions,
      sizes: sizesWithDescriptions,
      
      // Template information
      templateUrl: component.templateUrl,
      styleUrls: component.styleUrls,
      
      // Additional metadata
      encapsulation: component.encapsulation,
      changeDetection: component.changeDetection,
      providers: component.providers || [],
      
      // Source information
      sourceCode: {
        start: component.sourceCode?.start,
        end: component.sourceCode?.end
      }
    });
    
    // Rate limiting to avoid API throttling
    await sleep(100);
  }
  
  return components;
}

// Helper: Determine component category
function determineCategory(name, selector) {
  const categoryMap = {
    button: ['button', 'fab', 'icon-button', 'chip'],
    form: ['input', 'select', 'checkbox', 'radio', 'slider', 'toggle', 'form-field'],
    navigation: ['menu', 'toolbar', 'sidenav', 'tabs', 'stepper'],
    layout: ['card', 'expansion', 'grid-list', 'list', 'divider'],
    popups: ['dialog', 'snack-bar', 'tooltip', 'bottom-sheet'],
    dataDisplay: ['table', 'paginator', 'sort', 'tree'],
    feedback: ['progress-bar', 'progress-spinner', 'badge'],
    other: []
  };
  
  const lowerName = name.toLowerCase();
  const lowerSelector = (selector || '').toLowerCase();
  
  for (const [category, keywords] of Object.entries(categoryMap)) {
    if (keywords.some(keyword => 
      lowerName.includes(keyword) || lowerSelector.includes(keyword)
    )) {
      return category;
    }
  }
  
  return 'other';
}

// Helper: Convert component name to display name
function convertToDisplayName(name) {
  return name
    .replace(/([A-Z])/g, ' $1')
    .replace(/^./, str => str.toUpperCase())
    .trim();
}

// Helper: Sleep function for rate limiting
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Main execution
async function main() {
  try {
    console.log('=== Angular Material Component Documentation Generator ===\n');
    
    // Step 1: Generate Compodoc documentation
    runCompodoc();
    
    // Step 2: Parse Compodoc output
    console.log('\nParsing Compodoc output...');
    const compodocData = parseCompodocOutput();
    console.log(`✓ Found ${compodocData.components?.length || 0} components`);
    
    // Step 3: Process components with LLM
    const components = await processComponents(compodocData);
    
    // Step 4: Create final JSON structure
    const documentation = {
      meta : {
        generatedAt: new Date().toISOString(),
        version: compodocData.packageData?.version || 'unknown',
        totalComponents: components.length,
        generator: 'Angular Material Documentation Generator v1.0'
      },
      components
    };
    
    // Step 5: Save to file
    fs.writeFileSync(
      CONFIG.OUTPUT_FILE,
      JSON.stringify(documentation, null, 2),
      'utf-8'
    );
    
    console.log(`\n✓ Documentation successfully generated!`);
    console.log(`✓ Output file: ${CONFIG.OUTPUT_FILE}`);
    console.log(`✓ Total components documented: ${components.length}`);
    
  } catch (error) {
    console.error('\n✗ Error:', error.message);
    process.exit(1);
  }
}

// Run the script
main();
