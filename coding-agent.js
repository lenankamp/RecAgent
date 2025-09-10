const fs = require('fs').promises;
const http = require('http');
const path = require('path');
const express = require('express');
const bodyParser = require('body-parser');

const app = express();
const port = 3000;
const llmEndpoint = 'http://192.168.86.180:5001/v1/chat/completions';
const WORKSPACE_DIR = 'workspace';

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
  plan: [],
  currentStep: null,
  context: {},
  nestedPlans: [], // Stack for nested plans
  completedSteps: [],
  previousActionMessage: null,
  previousReasoning: null
};

app.use(express.static('public'));
app.use(bodyParser.json());

const systemPrompt = `
You are a coding agent tasked with completing programming tasks in a Node.js environment. You have access to the following actions:
- write: Write or replace a file with content (provide filename and content relative to the workspace directory).
- plan: Generate a more detailed plan for the current step if it is not possible to complete it directly (provide an array of step strings).

For each request, respond with a JSON object containing:
- reasoning: A couple paragraphs explaining the decision-making process, considering previously completed files and avoiding redundancy.
- action: One of 'write' or 'plan'.
- Additional fields based on the action (e.g., filename and content for write, steps for plan).

Provide clear reasoning and appropriate actions to progress toward completing the directive. A successful 'write' action completes the current step. For 'plan', generate specific, actionable sub-steps that:
- Break down the current step into file writes, prioritizing supporting files before the main file.
- Avoid repeating completed steps, existing plans, or existing files.
- Ensure all files maintain a flat structure in the workspace directory.
- Do NOT create empty files or placeholders; write complete, functional files.
You are only responsible for generating the code base, package.json files, and necessary configuration files. Execution and installs are handled by someone else. Generate package.json when dependencies are needed, but this is sufficient for installs. All files must be in the workspace directory with a flat structure.
`;

async function callLLM(prompt) {
  const requestBody = {
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: prompt }
    ],
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: 'coding_agent_response',
        schema: {
          type: 'object',
          properties: {
            reasoning: { type: 'string' },
            action: { type: 'string', enum: ['write', 'plan'] },
            filename: { type: 'string' },
            content: { type: 'string' },
            steps: { 
              type: 'array', 
              items: { type: 'string' }, 
              minItems: 2 
            }
          },
          required: ['reasoning', 'action'],
          additionalProperties: false
        }
      }
    }
  };

  return new Promise((resolve, reject) => {
    const req = http.request(
      llmEndpoint,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          try {
            const response = JSON.parse(data);
            console.log('LLM raw response:', response);
            resolve(response.choices[0].message.content);
          } catch (error) {
            reject(error);
          }
        });
      }
    );

    req.on('error', reject);
    req.write(JSON.stringify(requestBody));
    req.end();
  });
}

async function processStep() {
  if (!state.currentStep && state.plan.length === 0 && state.nestedPlans.length === 0) {
    return { status: 'idle', message: 'No active tasks' };
  }

  // Get the current plan (innermost nested plan or top-level plan)
  const currentPlan = state.nestedPlans.length > 0 ? state.nestedPlans[state.nestedPlans.length - 1] : state.plan;
  if (!state.currentStep && currentPlan.length > 0) {
    state.currentStep = currentPlan.shift();
  }

  if (!state.currentStep) {
    // Pop completed nested plan
    if (state.nestedPlans.length > 0) {
      state.nestedPlans.pop();
      state.currentStep = null;
      return processStep(); // Move to next step in parent plan
    }
    return { status: 'complete', message: 'All tasks completed' };
  }

  const prompt = `
Directive: ${state.directive}
Full Plan: ${JSON.stringify(state.plan)}
Nested Plans: ${JSON.stringify(state.nestedPlans)}
Completed Steps: ${JSON.stringify(state.completedSteps)}
Completed Files: ${JSON.stringify(Object.keys(state.context))}
Previous Action: ${state.previousActionMessage || 'None'}
Previous Reasoning: ${state.previousReasoning || 'None'}
Actions Available: write, plan

Current Objective: ${state.currentStep}
Provide a JSON response with:
- reasoning: Explanation of the current action to complete the current step, presuming the previous action was successful and considering existing files in context to avoid redundancy.
- action: One of 'write' or 'plan'.
- Additional fields as needed (e.g., filename, content for write; steps for plan). For 'plan', generate specific, actionable sub-steps that:
  - Break down the current step into a number of file writes to support it, specifying the plan in order from most specific with the last step being to complete the step and write the main file.
  - Avoid repeating completed steps, existing plans, or existing files in context.
  - Focus on advancing the current step toward completion with concrete tasks (e.g., writing specific code or configuration files).
  - Ensure all files maintain a flat structure in the workspace directory.
  - Do NOT create empty files or placeholders; write complete, functional files.
  - Do NOT repeat plans in Nested Plans or Completed Steps. If no new plan is possible, write a damn file to complete the step.
If the main file for the current step exists in context, plan supporting files if needed, or write a new file to extend functionality. Provide a strong justification for overwriting an existing file. Be bold—write a functional file or plan something fresh to move the project forward!
Example: For parsing LLM responses, write 'responseParser.js' with a function to extract 'narrative' and 'choices' from a JSON response like { narrative: string, choices: string[] }, or plan steps like 'Define response schema in schema.js' then 'Write responseParser.js to use the schema'.
`;

  const response = JSON.parse(await callLLM(prompt));
  const { reasoning, action } = response;

  console.log(`Reasoning: ${reasoning}, Action: ${action}`);

  // Store the current reasoning and action message for the next iteration
  state.previousReasoning = reasoning;
  let actionMessage = null;

  switch (action) {
    case 'write':
      try {
        const filePath = path.join(__dirname, WORKSPACE_DIR, response.filename);
        await fs.writeFile(filePath, response.content);
        state.context[response.filename] = response.content;
        actionMessage = `Wrote file ${response.filename}`;
        state.previousActionMessage = actionMessage;
        // Mark the current step as complete on successful write
        state.completedSteps.push(state.currentStep);
        state.currentStep = null;
        return { status: 'progress', message: actionMessage, reasoning, action };
      } catch (error) {
        actionMessage = `Failed to write file ${response.filename}: ${error.message}`;
        state.previousActionMessage = actionMessage;
        return { status: 'error', message: actionMessage, reasoning, action };
      }

    case 'plan':
      // Check if the plan already exists in nestedPlans
      const planExists = state.nestedPlans.some(
        (plan) => JSON.stringify(plan) === JSON.stringify(response.steps)
      );
      if (planExists) {
        actionMessage = `Plan already exists. Stop acting like a fucking idiot, get to work actually writing files if you can't have an original thought you dumbass.`;
        state.previousActionMessage = actionMessage;
        return { status: 'error', message: actionMessage, reasoning, action };
      }
      state.nestedPlans.push(response.steps);
      actionMessage = `Generated sub-plan for step: ${state.currentStep}`;
      state.previousActionMessage = actionMessage;
      return { status: 'progress', message: actionMessage, reasoning, action };

    default:
      actionMessage = `Invalid action: ${action}`;
      state.previousActionMessage = actionMessage;
      return { status: 'error', message: actionMessage, reasoning };
  }
}

// API to receive directives and start processing
app.post('/api/directive', async (req, res) => {
  const { directive } = req.body;
  if (!directive) {
    return res.status(400).json({ error: 'Directive is required' });
  }

  state = {
    directive,
    plan: [],
    currentStep: null,
    context: {},
    nestedPlans: [],
    completedSteps: [],
    previousActionMessage: null,
    previousReasoning: null
  };

  // Generate initial plan
  const prompt = `
Directive: ${directive}
Generate an initial plan to complete this directive. Provide a JSON response with:
- reasoning: Explanation of the plan, considering the need for a flat file structure.
- action: 'plan'
- steps: Array of step strings specifying files needed to complete the directive, ordered from most specific to most general, ending with the main file and package.json for any dependencies.
`;
  try {
    const response = JSON.parse(await callLLM(prompt));
    if (response.action === 'plan') {
      state.plan = response.steps;
      res.json({ status: 'started', message: 'Directive received, plan generated', steps: response.steps });
    } else {
      res.status(500).json({ error: 'Invalid initial plan response' });
    }
  } catch (error) {
    res.status(500).json({ error: `Failed to generate plan: ${error.message}` });
  }
});

// API to get current status
app.get('/api/status', async (req, res) => {
  const result = await processStep();
  res.json({
    directive: state.directive,
    plan: state.plan,
    nestedPlans: state.nestedPlans,
    currentStep: state.currentStep,
    completedSteps: state.completedSteps,
    context: state.context,
    previousActionMessage: state.previousActionMessage,
    previousReasoning: state.previousReasoning,
    ...result
  });
});

// Serve HTML interface
app.get('/', (req, res) => {
  res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Coding Agent</title>
  <style>
    body { font-family: Arial, sans-serif; margin: 20px; }
    textarea { width: 100%; height: 100px; }
    #status { margin-top: 20px; }
    pre { background: #f4f4f4; padding: 10px; border-radius: 5px; }
  </style>
</head>
<body>
  <h1>Coding Agent</h1>
  <h3>Enter Directive</h3>
  <textarea id="directive" placeholder="Enter your coding directive"></textarea>
  <button onclick="submitDirective()">Submit</button>
  <h3>Current Status</h3>
  <div id="status"></div>

  <script>
  async function submitDirective() {
    const directive = document.getElementById('directive').value;
    const response = await fetch('/api/directive', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ directive })
    });
    const result = await response.json();
    updateStatus();
  }

  async function updateStatus() {
    const response = await fetch('/api/status');
    const status = await response.json();
    const statusDiv = document.getElementById('status');
    statusDiv.innerHTML =
      '<pre>' +
      'Directive: ' + (status.directive || 'None') + '\\n' +
      'Current Step: ' + (status.currentStep || 'None') + '\\n' +
      'Plan: ' + JSON.stringify(status.plan, null, 2) + '\\n' +
      'Nested Plans: ' + JSON.stringify(status.nestedPlans, null, 2) + '\\n' +
      'Completed Steps: ' + JSON.stringify(status.completedSteps, null, 2) + '\\n' +
      'Context: ' + JSON.stringify(status.context, null, 2) + '\\n' +
      'Previous Action: ' + (status.previousActionMessage || 'None') + '\\n' +
      'Previous Reasoning: ' + (status.previousReasoning || 'None') + '\\n' +
      'Status: ' + status.status + '\\n' +
      'Message: ' + (status.message || '') + '\\n' +
      'Reasoning: ' + (status.reasoning || 'None') + '\\n' +
      'Action: ' + (status.action || 'None') + '\\n' +
      '</pre>';
    if (status.status !== 'complete') {
      setTimeout(updateStatus, 1000); // Poll for updates
    }
  }

  // Start polling for status updates
  updateStatus();
  </script>
</body>
</html>
  `);
});

// Initialize workspace and start server
ensureWorkspaceDir().then(() => {
  app.listen(port, () => {
    console.log(`Coding agent running at http://localhost:${port}`);
  });
});