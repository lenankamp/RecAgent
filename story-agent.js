const express = require('express');
const http = require('http');
const fs = require('fs').promises;
const path = require('path');
const bodyParser = require('body-parser');

const app = express();
const port = 3000;
const llmEndpoint = 'http://localhost:5001/v1/chat/completions'; // Using local endpoint
const WORKSPACE_DIR = 'workspace';
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || 'your-api-key-here'; // Replace with actual API key

// Ensure workspace directory exists
async function ensureWorkspaceDir() {
  const dirPath = path.join(__dirname, WORKSPACE_DIR);
  try {
    await fs.mkdir(dirPath, { recursive: true });
  } catch (error) {
    console.error(`Failed to create workspace directory: ${error.message}`);
  }
}

// State management
let state = {
  directive: '',
  setting: {
    hierarchy: [], // Array of { scope, name, neighbors: [{ scope, name }] }
    lore: [] // Array of { name, scope, description, searchTerms, isPrimary: boolean }
  },
  storyElements: {},
  actStructure: {},
  characters: [], // Array of { role, lore, bio }
  relations: {},
  actSummaries: [],
  sceneSummaries: [],
  context: {},
  currentStep: null,
  completedSteps: []
};

app.use(express.static('public'));
app.use(bodyParser.json());

// Helper function for LLM calls
async function callLLM(prompt, schema) {
  const requestBody = {
    messages: [
      { role: 'system', content: prompt },
      { role: 'user', content: 'Generate the response based on the provided schema.' }
    ],
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: 'response',
        schema: schema
      }
    }
  };

  return new Promise((resolve, reject) => {
    const req = http.request(
      llmEndpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${OPENROUTER_API_KEY}`
        }
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          try {
            const response = JSON.parse(data);
            const content = JSON.parse(response.choices[0].message.content);
            // Validate response against schema
            resolve(content);
          } catch (error) {
            console.error(`LLM call failed: ${error.message}`);
            reject(error);
          }
        });
      }
    );

    req.on('error', (error) => {
      console.error(`HTTP request failed: ${error.message}`);
      reject(error);
    });
    req.write(JSON.stringify(requestBody));
    req.end();
  });
}

// System prompts and schemas for each step
const prompts = {
  scopeHierarchy: {
    prompt: `
You are a setting designer for a five-act story. 
Given a directive, generate a hierarchical list of exactly 7 scopes that form a clear progression from the largest scope (e.g., country) to the smallest (e.g., apartments or objects) for the story's setting. 
Each scope should contain or be contained by the next, forming a chain (e.g., country → state → county → city → district → streets → apartments). 
For each scope, provide a concise descriptor (e.g., "city") and a specific, evocative name fitting the directive. Ensure no duplicate names or scopes. 
The fourth scope should be the primary setting for the story, with previous scopes providing broader context.
`,
    schema: {
      type: 'object',
      properties: {
        reasoning: { type: 'string' },
        hierarchy: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              scope: { type: 'string' },
              name: { type: 'string' }
            },
            required: ['scope', 'name']
          },
          minItems: 7,
          maxItems: 7
        }
      },
      required: ['reasoning', 'hierarchy']
    }
  },
  loreEntry: {
    prompt: `
Given a location name, scope, parent descriptions, and the directive, write a lore entry with a detailed description and search terms relevant to the location, e.g., other ambiguous names or related terms.
The description should be vivid, 100-200 words, and contextually consistent with parent locations. 
Incorporate parent descriptions to ensure coherence.
`,
    schema: {
      type: 'object',
      properties: {
        reasoning: { type: 'string' },
        name: { type: 'string' },
        description: { type: 'string' },
        searchTerms: { type: 'array', items: { type: 'string' }, minItems: 4 }
      },
      required: ['reasoning', 'name', 'description', 'searchTerms']
    }
  },
  neighborLore: {
    prompt: `
Given a scope, primary location name, primary location description, parent descriptions, and the directive, generate 5 neighboring locations at the same scope level as the primary location. 
For each neighbor, provide a name and a lore entry with a detailed description (100-200 words) and relevant search terms e.g. other ambiguous names or related terms for the location. 
Ensure neighbors are distinct from the primary location and each other and contextually consistent with the parent descriptions.
`,
    schema: {
      type: 'object',
      properties: {
        reasoning: { type: 'string' },
        neighbors: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              description: { type: 'string' },
              searchTerms: { type: 'array', items: { type: 'string' }, minItems: 4 }
            },
            required: ['name', 'description', 'searchTerms']
          },
          minItems: 5,
          maxItems: 5
        }
      },
      required: ['reasoning', 'neighbors']
    }
  },
  storyElements: {
    prompt: `
Given the directive and primary setting scope, define the story's general theme, protagonist professions, and nature of conflict. 
For each, provide six vague options to allow creative interpretation, ensuring alignment with the directive and setting.
`,
    schema: {
      type: 'object',
      properties: {
        reasoning: { type: 'string' },
        themes: { type: 'array', items: { type: 'string' }, minItems: 6, maxItems: 6 },
        professions: { type: 'array', items: { type: 'string' }, minItems: 6, maxItems: 6 },
        conflicts: { type: 'array', items: { type: 'string' }, minItems: 6, maxItems: 6 }
      },
      required: ['reasoning', 'themes', 'professions', 'conflicts']
    }
  },
  actStructure: {
    prompt: `
Given the directive, setting scope, parent descriptions, theme, protagonist profession, and conflict, outline a five-act structure. 
Provide six options, each with a writing style and two-sentence summaries for each act, ensuring progression from exposition to resolution. If the directive is specific on writing style, it is better to conform to it rather than diversify.
`,
    schema: {
      type: 'object',
      properties: {
        reasoning: { type: 'string' },
        options: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              style: { type: 'string' },
              act1: { type: 'string' },
              act2: { type: 'string' },
              act3: { type: 'string' },
              act4: { type: 'string' },
              act5: { type: 'string' }
            },
            required: ['style', 'act1', 'act2', 'act3', 'act4', 'act5']
          },
          minItems: 6,
          maxItems: 6
        }
      },
      required: ['reasoning', 'options']
    }
  },
  characterRoles: {
    prompt: `
Given the act structure, list each character role needed for the story as an individual string in the array, ordered from most to least significant. 
Include all persons or creatures named in the act structure and other roles as needed. Each role should be an individual person or creature to be cast.
Anyone not specifically named should be given a generic role description (e.g., "Protagonist", "Love Interest", "Vendor").
`,
    schema: {
      type: 'object',
      properties: {
        reasoning: { type: 'string' },
        roles: { type: 'array', items: { type: 'string' }, minItems: 3 }
      },
      required: ['reasoning', 'roles']
    }
  },
  characterContext: {
    prompt: `
Given a character role, setting lore, theme, protagonist profession, conflict, and act structure, identify the most relevant lore entries (including primary and neighbor locations) for the character's bio. 
Rank lore entries by relevance to the character's role, personality, background, and story involvement, based on the directive, theme, profession, conflict, and act structure. 
Return all lore entries deemed relevant, ordered from most to least relevant.
`,
    schema: {
      type: 'object',
      properties: {
        reasoning: { type: 'string' },
        role: { type: 'string' },
        lore: { type: 'array', items: { type: 'string' }, minItems: 1 }
      },
      required: ['reasoning', 'role', 'lore']
    }
  },
  characterBio: {
    prompt: `
You are tasked with creating a detailed character bio for a specific role in a five-act story, ensuring the bio reflects the character's unique role in the narrative. 
The character's role is the primary driver of their identity, shaping their personality, background, and motivations. 
Use the provided role to craft a distinct bio that differentiates this character from others. 
Incorporate the selected lore entries to ground the character in the story’s setting. 
Use the theme, protagonist profession, conflict, and act structure as supporting context to ensure narrative coherence, but do not let them overshadow the character's role-specific traits. 
Include:
- General description (appearance, demeanor)
- Occupation (tied to the role and setting)
- Dress style (reflecting role and setting)
- Speech style (unique to the character’s role)
- Sample quote (illustrating their personality)
- Physical build
- Ambition (role-specific goals)
- Personality quirk
- Name (fitting the role and setting)
Supporting context:
- Theme: {theme}
- Protagonist Profession: {profession}
- Conflict: {conflict}
- Selected Lore Entries: {lore}
- Act Structure: {actStructure}
- Role: {role}
Write a detailed character bio based on the above information, prioritizing the role to ensure a unique and distinct character.
`,
    schema: {
      type: 'object',
      properties: {
        reasoning: { type: 'string' },
        role: { type: 'string' },
        description: { type: 'string' },
        occupation: { type: 'string' },
        dressStyle: { type: 'string' },
        speechStyle: { type: 'string' },
        sampleQuote: { type: 'string' },
        physicalBuild: { type: 'string' },
        ambition: { type: 'string' },
        quirk: { type: 'string' },
        name: { type: 'string' }
      },
      required: ['reasoning', 'role', 'description', 'occupation', 'dressStyle', 'speechStyle', 'sampleQuote', 'physicalBuild', 'ambition', 'quirk', 'name']
    }
  },
  relations: {
    prompt: `
Given the list of character bios, generate a relations object mapping each character's name to an object with one-word relations to other characters (e.g., brother, rival, boss). 
Only include meaningful relations that reflect the story's dynamics.
`,
    schema: {
      type: 'object',
      properties: {
        reasoning: { type: 'string' },
        relations: {
          type: 'object',
          additionalProperties: {
            type: 'object',
            additionalProperties: { type: 'string' }
          }
        }
      },
      required: ['reasoning', 'relations']
    }
  },
  actContext: {
    prompt: `
Given the act number, setting lore, act structure, and character roles with their selected lore entries, identify the most relevant characters and lore entries for the act. 
Rank characters and lore entries (including primary and neighbor locations) by relevance to the act's narrative focus, based on the act structure summary and character lore alignment. 
Return all characters and lore entries deemed relevant, ordered from most to least relevant.
`,
    schema: {
      type: 'object',
      properties: {
        reasoning: { type: 'string' },
        actNumber: { type: 'number' },
        characters: { type: 'array', items: { type: 'string' }, minItems: 1 },
        lore: { type: 'array', items: { type: 'string' }, minItems: 1 }
      },
      required: ['reasoning', 'actNumber', 'characters', 'lore']
    }
  },
  actSummary: {
    prompt: `
Given the act number, selected characters, selected lore entries, and the act structure summary for this act, write a five-paragraph summary for the act. 
Focus on the act's role in the story's progression, as outlined in the act structure summary.
Supporting context:
- Selected Characters: {characters}
- Selected Lore Entries: {lore}
Act Structure Summary: {actStructure}
Act Number: {actNumber}
Write the act summary based on the above information.
`,
    schema: {
      type: 'object',
      properties: {
        reasoning: { type: 'string' },
        summary: { type: 'string' }
      },
      required: ['reasoning', 'summary']
    }
  },
  sceneContext: {
    prompt: `
Given the act number, act summary, setting lore, and character roles with their selected lore entries, identify the most relevant characters and lore entries (including primary and neighbor locations) for the scenes in this act. 
Rank characters and lore entries by relevance to the act summary's events and themes, based on character lore alignment and narrative fit. 
Return all characters and lore entries deemed relevant, ordered from most to least relevant.
`,
    schema: {
      type: 'object',
      properties: {
        reasoning: { type: 'string' },
        actNumber: { type: 'number' },
        characters: { type: 'array', items: { type: 'string' }, minItems: 1 },
        lore: { type: 'array', items: { type: 'string' }, minItems: 1 }
      },
      required: ['reasoning', 'actNumber', 'characters', 'lore']
    }
  },
  sceneSummary: {
    prompt: `
Given the act number, act summary, selected characters, selected lore entries, and the act structure summary for this act, generate 2-4 short scene descriptions for the act. 
Use only the provided characters and lore entries to ensure narrative focus and coherence. 
Each description should specify the location (from selected lore) and key character interactions.
Supporting context:
- Selected Characters: {characters}
- Selected Lore Entries: {lore}
Act Structure Summary: {actStructure}
Act Number: {actNumber}
Act Summary: {actSummary}
Generate the scene descriptions based on the above information.
`,
    schema: {
      type: 'object',
      properties: {
        reasoning: { type: 'string' },
        scenes: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 4 }
      },
      required: ['reasoning', 'scenes']
    }
  },
  sceneContent: {
    prompt: `
You are writing a scene for a five-act play based on the user-provided directive and act structure style. 
The five-act structure follows this progression:
- Act I: Exposition, introducing characters, setting, and conflict.
- Act II: Rising action, escalating tension and complications.
- Act III: Climax, the turning point with peak conflict.
- Act IV: Falling action, consequences unfold toward resolution.
- Act V: Resolution, tying up conflicts and concluding the story.
Write a detailed scene in standard play format with character names, full dialogue, minimal stage directions, and music cues if applicable, adhering to the style specified in the act structure and the user directive.
Focus primarily on the scene description to capture the intended action, dialogue, and atmosphere. 
Use the character bios and selected lore entries as supplementary context to ensure consistency, but prioritize the scene description for narrative focus. 
Ensure the scene aligns with the act's role in the five-act progression and maintains narrative flow with other scenes in the act.
Supporting context:
- Directive: {directive}
- Act Structure Style: {style}
- Five-Act Structure Summaries: {actStructure}
- Current Act Number: {actNumber}
- Scenes in This Act: {actScenes}
- Character Bios: {characters}
- Selected Lore Entries: {lore}
Scene Description: {sceneDescription}
Write the scene based on the above information with a critical focus on entertaining and engaging dialogue.
`,
    schema: {
      type: 'object',
      properties: {
        reasoning: { type: 'string' },
        content: { type: 'string' }
      },
      required: ['reasoning', 'content']
    }
  },
  sceneComparison: {
    prompt: `
Given the scene description, two generated scenes, the user directive, act structure style, and act context, compare and critique the scenes to determine which is better written and adheres more closely to the scene description. 
Evaluate based on:
1. **Writing Quality**: Clarity, wit, sharpness of dialogue and consistency with the specified style.
2. **Adherence**: How well the scene captures the intended action, character interactions, location, and atmosphere from the scene description, aligning with the directive and act structure style.
3. **Narrative Flow**: How well the scene fits the act's role in the five-act progression (Act I: exposition, Act II: rising action, Act III: climax, Act IV: falling action, Act V: resolution) and maintains pacing with other scenes in the act.
Return a JSON object identifying the better scene ("Scene 1" or "Scene 2") and providing reasoning for the choice.
Context:
- Directive: {directive}
- Act Structure Style: {style}
- Five-Act Structure Summaries: {actStructure}
- Current Act Number: {actNumber}
- Scenes in This Act: {actScenes}
- Scene Description: {sceneDescription}
- Scene 1: {scene1}
- Scene 2: {scene2}
`,
    schema: {
      type: 'object',
      properties: {
        reasoning: { type: 'string' },
        betterScene: { type: 'string', enum: ['Scene 1', 'Scene 2'] }
      },
      required: ['reasoning', 'betterScene']
    }
  }
};

// Helper to pick a random item from an array
function randomChoice(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

// Process steps sequentially
async function processStep() {
  // If no directive, return idle status
  if (!state.directive) {
    return { status: 'idle', message: 'Waiting for a directive' };
  }

  // If all steps are complete
  if (!state.currentStep && state.completedSteps.length === 14) {
    return { status: 'complete', message: 'Story generation completed' };
  }

  // Set initial step if none is active
  if (!state.currentStep) {
    console.log('Starting step', state.completedSteps.length + 1);
    state.currentStep = state.completedSteps.length + 1;
  }

  let result;
  switch (state.currentStep) {
    case 1: // Generate scope hierarchy
      result = await callLLM(
        `${prompts.scopeHierarchy.prompt}\nDirective: ${state.directive}`,
        prompts.scopeHierarchy.schema
      );
      state.setting.hierarchy = result.hierarchy.map(loc => ({ ...loc, neighbors: [] }));
      state.context['scopeHierarchy'] = result;
      state.completedSteps.push(state.currentStep);
      state.currentStep = null;
      return { status: 'progress', message: 'Generated scope hierarchy' };
    case 2: // Generate primary lore entries
      if (!state.setting.lore) state.setting.lore = [];
      const processedNames = new Set(state.setting.lore.map(l => l.name));
      let generated = false;
      for (let loc of state.setting.hierarchy) {
        if (!processedNames.has(loc.name)) {
          const parentDescriptions = state.setting.lore
            .filter(l => state.setting.hierarchy.indexOf(state.setting.hierarchy.find(h => h.name === l.name)) < state.setting.hierarchy.indexOf(loc))
            .map(l => l.description)
            .join('\n');
          result = await callLLM(
            `${prompts.loreEntry.prompt}\nDirective: ${state.directive}\nLocation Name: ${loc.name}\nScope: ${loc.scope}\nParent Descriptions: ${parentDescriptions || 'None'}`,
            prompts.loreEntry.schema
          );
          state.setting.lore.push({ ...result, scope: loc.scope, isPrimary: true });
          state.context[`lore_${loc.name}`] = result;
          processedNames.add(loc.name);
          generated = true;
          return { status: 'progress', message: `Generated primary lore for ${loc.name}` };
        }
      }
      if (!generated) {
        state.completedSteps.push(state.currentStep);
        state.currentStep = null;
        return { status: 'progress', message: `Completed primary lore generation` };
      }
      break;
    case 3: // Generate neighbor lore entries
      if (!state.context.neighborLore) state.context.neighborLore = [];
      const maxLoreEntries = 42;
      const currentLoreCount = state.setting.lore.length;
      if (currentLoreCount >= maxLoreEntries) {
        state.completedSteps.push(state.currentStep);
        state.currentStep = null;
        return { status: 'progress', message: `Reached max lore entries (${maxLoreEntries})` };
      }
      for (let loc of state.setting.hierarchy) {
        if (loc.neighbors.length === 0 && loc.scope.toLowerCase() !== 'objects' && currentLoreCount + 5 <= maxLoreEntries) {
          const primaryLore = state.setting.lore.find(l => l.name === loc.name);
          const parentDescriptions = state.setting.lore
            .filter(l => state.setting.hierarchy.indexOf(state.setting.hierarchy.find(h => h.name === l.name)) < state.setting.hierarchy.indexOf(loc))
            .map(l => l.description)
            .join('\n');
          result = await callLLM(
            `${prompts.neighborLore.prompt}\nDirective: ${state.directive}\nScope: ${loc.scope}\nPrimary Location Name: ${loc.name}\nPrimary Location Description: ${primaryLore?.description || 'None'}\nParent Descriptions: ${parentDescriptions || 'None'}`,
            prompts.neighborLore.schema
          );
          loc.neighbors = result.neighbors.map(n => ({ scope: loc.scope, name: n.name }));
          for (let neighbor of result.neighbors) {
            state.setting.lore.push({ ...neighbor, scope: loc.scope, isPrimary: false });
            state.context[`lore_${neighbor.name}`] = neighbor;
          }
          state.context.neighborLore.push(result);
          return { status: 'progress', message: `Generated neighbors for ${loc.name}` };
        }
      }
      state.completedSteps.push(state.currentStep);
      state.currentStep = null;
      return { status: 'progress', message: `Completed neighbor lore generation` };
    case 4: // Define story elements
      const cityScope = state.setting.hierarchy[3] || state.setting.hierarchy[0];
      result = await callLLM(
        `${prompts.storyElements.prompt}\nDirective: ${state.directive}\nPrimary Scope: ${cityScope.scope}\nPrimary Name: ${cityScope.name}`,
        prompts.storyElements.schema
      );
      state.storyElements = {
        theme: randomChoice(result.themes),
        profession: randomChoice(result.professions),
        conflict: randomChoice(result.conflicts)
      };
      state.context['storyElements'] = result;
      state.completedSteps.push(state.currentStep);
      state.currentStep = null;
      return { status: 'progress', message: `Generated story elements` };
    case 5: // Generate act structure
      result = await callLLM(
        `${prompts.actStructure.prompt}\nDirective: ${state.directive}\nSetting Scope: ${state.setting.hierarchy[3]?.scope || 'city'}\nParent Descriptions: ${state.setting.lore.filter(l => state.setting.hierarchy.slice(0, 3).some(h => h.name === l.name)).map(l => l.description).join('\n')}\nTheme: ${state.storyElements.theme}\nProtagonist Profession: ${state.storyElements.profession}\nConflict: ${state.storyElements.conflict}`,
        prompts.actStructure.schema
      );
      state.actStructure = randomChoice(result.options);
      state.context['actStructure'] = result;
      state.completedSteps.push(state.currentStep);
      state.currentStep = null;
      return { status: 'progress', message: `Generated act structure` };
    case 6: // Generate character roles
      result = await callLLM(
        `${prompts.characterRoles.prompt}\nAct Structure: ${JSON.stringify(state.actStructure)}`,
        prompts.characterRoles.schema
      );
      state.characters = result.roles.map(role => ({ role, lore: null, bio: null }));
      state.context['characterRoles'] = result;
      console.log(`Generated character roles: ${JSON.stringify(state.characters.map(c => c.role))}`);
      state.completedSteps.push(state.currentStep);
      state.currentStep = null;
      return { status: 'progress', message: `Generated character roles` };
    case 7: // Generate character context
      console.log(`Step 7: Starting character context generation, characters: ${JSON.stringify(state.characters.map(c => ({ role: c.role, lore: c.lore })))}`);
      let updated = false;
      for (let char of state.characters) {
        if (!char.lore) {
          try {
            result = await callLLM(
              `Directive: ${state.directive}\nTheme: ${state.storyElements.theme}\nProtagonist Profession: ${state.storyElements.profession}\nConflict: ${state.storyElements.conflict}\nSetting Lore: ${JSON.stringify(state.setting.lore)}\nAct Structure: ${JSON.stringify(state.actStructure)}Role: ${char.role}\n${prompts.characterContext.prompt}\n`,
              prompts.characterContext.schema
            );
            char.lore = result.lore;
            state.context[`context_${char.role}`] = result;
            console.log(`Generated context for ${char.role}: ${JSON.stringify(result.lore)}`);
            updated = true;
          } catch (error) {
            console.error(`Failed to generate context for ${char.role}: ${error.message}`);
            char.lore = [state.setting.hierarchy[3]?.name || 'default_location'];
            state.context[`context_${char.role}`] = {
              reasoning: `Fallback due to error: ${error.message}`,
              role: char.role,
              lore: char.lore
            };
            console.log(`Assigned fallback context for ${char.role}: ${JSON.stringify(char.lore)}`);
            updated = true;
          }
        }
      }
      console.log(`Step 7: Updated characters: ${JSON.stringify(state.characters.map(c => ({ role: c.role, lore: c.lore })))}`);
      if (updated) {
        return { status: 'progress', message: `Generated context for characters` };
      } else {
        state.completedSteps.push(state.currentStep);
        state.currentStep = null;
        return { status: 'progress', message: `Completed character context selection` };
      }
    case 8: // Generate character bios
      console.log(`Step 8: Starting character bio generation, characters: ${JSON.stringify(state.characters.map(c => ({ role: c.role, lore: c.lore, bio: !!c.bio })))}`);
      let bioUpdated = false;
      for (let char of state.characters) {
        if (!char.bio) {
          try {
            const selectedLore = state.setting.lore
              .filter(l => char.lore.includes(l.name))
              .map(l => ({ name: l.name, description: l.description }));
            console.log(`Generating bio for ${char.role} with prompt context: Role=${char.role}, Lore=${JSON.stringify(char.lore)}`);
            result = await callLLM(
              `${prompts.characterBio.prompt.replace('{role}', char.role).replace('{lore}', JSON.stringify(selectedLore)).replace('{theme}', state.storyElements.theme).replace('{profession}', state.storyElements.profession).replace('{conflict}', state.storyElements.conflict).replace('{actStructure}', JSON.stringify(state.actStructure))}`,
              prompts.characterBio.schema
            );
            char.bio = result;
            state.context[`bio_${char.role}`] = result;
            console.log(`Generated bio for ${char.role}: ${JSON.stringify({ name: result.name, role: result.role, occupation: result.occupation, ambition: result.ambition })}`);
            bioUpdated = true;
          } catch (error) {
            console.error(`Failed to generate bio for ${char.role}: ${error.message}`);
            return { status: 'error', message: `Failed to generate bio for ${char.role}: ${error.message}` };
          }
        }
      }
      console.log(`Step 8: Updated characters: ${JSON.stringify(state.characters.map(c => ({ role: c.role, lore: c.lore, bio: !!c.bio })))}`);
      if (bioUpdated) {
        return { status: 'progress', message: `Generated bios for characters` };
      } else {
        state.completedSteps.push(state.currentStep);
        state.currentStep = null;
        return { status: 'progress', message: `Completed character bios` };
      }
    case 9: // Generate relations
      if (!state.characters.every(char => char.bio)) {
        return { status: 'error', message: 'Cannot generate relations: missing character bios' };
      }
      result = await callLLM(
        `${prompts.relations.prompt}\nCharacter Bios: ${JSON.stringify(state.characters.map(c => c.bio))}`,
        prompts.relations.schema
      );
      state.relations = result.relations;
      state.context['relations'] = result;
      state.completedSteps.push(state.currentStep);
      state.currentStep = null;
      return { status: 'progress', message: `Generated character relations` };
    case 10: // Identify act summary context
      if (!state.context.actContexts) state.context.actContexts = [];
      if (state.context.actContexts.length < 5) {
        const actNum = state.context.actContexts.length + 1;
        result = await callLLM(
          `${prompts.actContext.prompt}\nAct Number: ${actNum}\nSetting Lore: ${JSON.stringify(state.setting.lore)}\nAct Structure: ${JSON.stringify(state.actStructure)}\nCharacter Roles: ${JSON.stringify(state.characters.map(c => ({ role: c.role, lore: c.lore })))}`,
          prompts.actContext.schema
        );
        state.context.actContexts.push(result);
        state.context[`actContext${actNum}`] = result;
        return { status: 'progress', message: `Identified context for Act ${actNum}` };
      }
      state.completedSteps.push(state.currentStep);
      state.currentStep = null;
      return { status: 'progress', message: `Completed act context identification` };
    case 11: // Generate act summaries
      if (!state.actSummaries) state.actSummaries = [];
      if (state.actSummaries.length < 5) {
        const actNum = state.actSummaries.length + 1;
        const actContext = state.context.actContexts[actNum - 1];
        const selectedCharacters = state.characters
          .filter(c => actContext.characters.includes(c.bio?.name || c.role))
          .map(c => c.bio);
        const selectedLore = state.setting.lore
          .filter(l => actContext.lore.includes(l.name))
          .map(l => ({ name: l.name, description: l.description }))
          .sort((a, b) => actContext.lore.indexOf(b.name) - actContext.lore.indexOf(a.name)); // Reverse to least-to-most relevant
        result = await callLLM(
          `${prompts.actSummary.prompt.replace('{characters}', JSON.stringify(selectedCharacters)).replace('{lore}', JSON.stringify(selectedLore)).replace('{actStructure}', state.actStructure[`act${actNum}`]).replace('{actNumber}', actNum)}`,
          prompts.actSummary.schema
        );
        state.actSummaries.push({ ...result, characters: actContext.characters, lore: actContext.lore });
        state.context[`actSummary${actNum}`] = result;
        return { status: 'progress', message: `Generated summary for Act ${actNum}` };
      }
      state.completedSteps.push(state.currentStep);
      state.currentStep = null;
      return { status: 'progress', message: `Completed act summaries` };
    case 12: // Identify scene summary context
      if (!state.context.sceneContexts) state.context.sceneContexts = [];
      if (state.context.sceneContexts.length < 5) {
        const actNum = state.context.sceneContexts.length + 1;
        result = await callLLM(
          `${prompts.sceneContext.prompt}\nAct Number: ${actNum}\nAct Summary: ${state.actSummaries[actNum - 1].summary}\nSetting Lore: ${JSON.stringify(state.setting.lore)}\nCharacter Roles: ${JSON.stringify(state.characters.map(c => ({ role: c.role, lore: c.lore })))}`,
          prompts.sceneContext.schema
        );
        state.context.sceneContexts.push(result);
        state.context[`sceneContext${actNum}`] = result;
        return { status: 'progress', message: `Identified scene context for Act ${actNum}` };
      }
      state.completedSteps.push(state.currentStep);
      state.currentStep = null;
      return { status: 'progress', message: `Completed scene context identification` };
    case 13: // Generate scene summaries
      if (!state.sceneSummaries) state.sceneSummaries = [];
      if (state.sceneSummaries.length < 5) {
        const actNum = state.sceneSummaries.length + 1;
        const sceneContext = state.context.sceneContexts[actNum - 1];
        const selectedCharacters = state.characters
          .filter(c => sceneContext.characters.includes(c.bio?.name || c.role))
          .map(c => c.bio);
        const selectedLore = state.setting.lore
          .filter(l => sceneContext.lore.includes(l.name))
          .map(l => ({ name: l.name, description: l.description }))
          .sort((a, b) => sceneContext.lore.indexOf(b.name) - sceneContext.lore.indexOf(a.name)); // Reverse to least-to-most relevant
        result = await callLLM(
          `${prompts.sceneSummary.prompt.replace('{characters}', JSON.stringify(selectedCharacters)).replace('{lore}', JSON.stringify(selectedLore)).replace('{actStructure}', state.actStructure[`act${actNum}`]).replace('{actSummary}', state.actSummaries[actNum - 1].summary).replace('{actNumber}', actNum)}`,
          prompts.sceneSummary.schema
        );
        state.sceneSummaries.push({ ...result, characters: sceneContext.characters, lore: sceneContext.lore });
        state.context[`sceneSummary${actNum}`] = result;
        return { status: 'progress', message: `Generated scene summaries for Act ${actNum}` };
      }
      state.completedSteps.push(state.currentStep);
      state.currentStep = null;
      return { status: 'progress', message: `Completed scene summaries, now for the longest part.` };
    case 14: // Write play
      let playContent = `Title: ${state.setting.hierarchy[3]?.name || 'Story'} Story\n\n`;
      for (let actNum = 1; actNum <= 5; actNum++) {
        playContent += `ACT ${actNum}\n\n`;
        const sceneContext = state.context.sceneContexts[actNum - 1];
        const selectedCharacters = state.characters
          .filter(c => sceneContext.characters.includes(c.bio?.name || c.role))
          .map(c => c.bio);
        const selectedLore = state.setting.lore
          .filter(l => sceneContext.lore.includes(l.name))
          .map(l => ({ name: l.name, description: l.description }))
          .sort((a, b) => sceneContext.lore.indexOf(b.name) - sceneContext.lore.indexOf(a.name)); // Reverse to least-to-most relevant
        const scenes = state.sceneSummaries[actNum - 1].scenes;
        for (let sceneNum = 0; sceneNum < scenes.length; sceneNum++) {
          const sceneKey = `scene${actNum}_${sceneNum + 1}`;
          state.context[`${sceneKey}_versions`] = [];
          state.context[`${sceneKey}_comparisons`] = [];
          let bestScene = null;

          // Generate 5 scene versions and compare iteratively
          for (let iteration = 1; iteration <= 5; iteration++) {
            // Generate a new scene
            const actStructureSummaries = JSON.stringify({
              act1: state.actStructure.act1,
              act2: state.actStructure.act2,
              act3: state.actStructure.act3,
              act4: state.actStructure.act4,
              act5: state.actStructure.act5
            });
            const actScenes = JSON.stringify(scenes);
            const sceneResult = await callLLM(
              `${prompts.sceneContent.prompt.replace('{directive}', state.directive).replace('{style}', state.actStructure.style).replace('{actStructure}', actStructureSummaries).replace('{actNumber}', actNum).replace('{actScenes}', actScenes).replace('{characters}', JSON.stringify(selectedCharacters)).replace('{lore}', JSON.stringify(selectedLore)).replace('{sceneDescription}', scenes[sceneNum])}`,
              prompts.sceneContent.schema
            );
            state.context[`${sceneKey}_versions`].push({ iteration, ...sceneResult });

            if (iteration === 1) {
              // First iteration: set as best scene
              bestScene = sceneResult;
            } else {
              // Compare with previous best
              const comparisonResult = await callLLM(
                `${prompts.sceneComparison.prompt.replace('{directive}', state.directive).replace('{style}', state.actStructure.style).replace('{actStructure}', actStructureSummaries).replace('{actNumber}', actNum).replace('{actScenes}', actScenes).replace('{sceneDescription}', scenes[sceneNum]).replace('{scene1}', bestScene.content).replace('{scene2}', sceneResult.content)}`,
                prompts.sceneComparison.schema
              );
              state.context[`${sceneKey}_comparisons`].push(comparisonResult);
              if (comparisonResult.betterScene === 'Scene 2') {
                bestScene = sceneResult;
              }
            }
          }

          // Use the best scene for the play
          playContent += `Scene ${sceneNum + 1}\n${bestScene.content}\n\n`;
          state.context[sceneKey] = bestScene;
        }
      }
      const filePath = path.join(__dirname, WORKSPACE_DIR, `${(state.setting.hierarchy[3]?.name || 'story').replace(/\s+/g, '_').toLowerCase()}_play.txt`);
      await fs.writeFile(filePath, playContent);
      state.context['play'] = { filename: `${(state.setting.hierarchy[3]?.name || 'story').replace(/\s+/g, '_').toLowerCase()}_play.txt`, content: playContent };
      state.completedSteps.push(state.currentStep);
      state.currentStep = null;
      return { status: 'progress', message: `Wrote play to ${filePath}` };
  }
  return { status: 'progress', message: `Completed step ${state.completedSteps.length}` };
}

// API to receive directives
app.post('/api/directive', async (req, res) => {
  const { directive } = req.body;
  if (!directive) {
    return res.status(400).json({ error: 'Directive is required' });
  }

  // Reset state for new directive
  state = {
    directive,
    setting: {
      hierarchy: [],
      lore: []
    },
    storyElements: {},
    actStructure: {},
    characters: [],
    relations: {},
    actSummaries: [],
    sceneSummaries: [],
    context: {},
    currentStep: null,
    completedSteps: []
  };

  res.json({ status: 'started', message: 'Directive received, starting story generation' });
});

// API to get current status
app.get('/api/status', async (req, res) => {
  if (!state.directive) {
    return res.json({
      directive: state.directive,
      setting: state.setting,
      storyElements: state.storyElements,
      actStructure: state.actStructure,
      characters: state.characters,
      relations: state.relations,
      actSummaries: state.actSummaries,
      sceneSummaries: state.sceneSummaries,
      context: state.context,
      currentStep: state.currentStep,
      completedSteps: state.completedSteps,
      status: 'idle',
      message: 'Waiting for a directive'
    });
  }

  try {
    const result = await processStep();
    res.json({
      directive: state.directive,
      setting: state.setting,
      storyElements: state.storyElements,
      actStructure: state.actStructure,
      characters: state.characters,
      relations: state.relations,
      actSummaries: state.actSummaries,
      sceneSummaries: state.sceneSummaries,
      context: state.context,
      currentStep: state.currentStep,
      completedSteps: state.completedSteps,
      ...result
    });
  } catch (error) {
    console.error(`Error in /api/status: ${error.message}`);
    res.status(500).json({ status: 'error', message: `Server error: ${error.message}` });
  }
});

// Serve HTML interface
app.get('/', (req, res) => {
  res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Story Generator</title>
  <style>
    body { font-family: Arial, sans-serif; margin: 20px; }
    textarea { width: 100%; height: 100px; }
    #status { margin-top: 20px; }
    pre { background: #f4f4f4; padding: 10px; border-radius: 5px; }
  </style>
</head>
<body>
  <h1>Story Generator</h1>
  <h3>Enter Story Directive</h3>
  <textarea id="directive" placeholder="Enter your story directive (e.g., 'a romantic comedy set in an urban cyberpunk dystopia')"></textarea>
  <button onclick="submitDirective()">Submit</button>
  <h3>Current Status</h3>
  <div id="status"></div>

  <script>
    async function submitDirective() {
      const directive = document.getElementById('directive').value;
      if (!directive) {
        alert('Please enter a directive');
        return;
      }
      try {
        const response = await fetch('/api/directive', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ directive })
        });
        const result = await response.json();
        if (result.status === 'started') {
          updateStatus();
        } else {
          document.getElementById('status').innerHTML = '<pre>Error: ' + result.error + '</pre>';
        }
      } catch (error) {
        document.getElementById('status').innerHTML = '<pre>Error: ' + error.message + '</pre>';
      }
    }

    async function updateStatus() {
      try {
        const response = await fetch('/api/status');
        const status = await response.json();
        const statusDiv = document.getElementById('status');
        statusDiv.innerHTML =
          '<pre>' +
          'Directive: ' + (status.directive || 'None') + '\\n' +
          'Current Step: ' + (status.currentStep || 'None') + '\\n' +
          'Completed Steps: ' + JSON.stringify(status.completedSteps, null, 2) + '\\n' +
          'Setting: ' + JSON.stringify(status.setting, null, 2) + '\\n' +
          'Story Elements: ' + JSON.stringify(status.storyElements, null, 2) + '\\n' +
          'Act Structure: ' + JSON.stringify(status.actStructure, null, 2) + '\\n' +
          'Characters: ' + JSON.stringify(status.characters, null, 2) + '\\n' +
          'Relations: ' + JSON.stringify(status.relations, null, 2) + '\\n' +
          'Act Summaries: ' + JSON.stringify(status.actSummaries, null, 2) + '\\n' +
          'Scene Summaries: ' + JSON.stringify(status.sceneSummaries, null, 2) + '\\n' +
          'Context: ' + JSON.stringify(status.context, null, 2) + '\\n' +
          'Status: ' + status.status + '\\n' +
          'Message: ' + (status.message || '') + '\\n' +
          '</pre>';
        if (status.status !== 'complete' && status.status !== 'error') {
          setTimeout(updateStatus, 2000); // Poll every 2 seconds
        }
      } catch (error) {
        document.getElementById('status').innerHTML = '<pre>Error: ' + error.message + '</pre>';
      }
    }

    // Initial status check
    updateStatus();
  </script>
</body>
</html>
  `);
});

// Initialize workspace and start server
ensureWorkspaceDir().then(() => {
  app.listen(port, () => {
    console.log(`Story generator running at http://localhost:${port}`);
  });
});