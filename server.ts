import express from "express";
import path from "path";
import fs from "fs";
import dotenv from "dotenv";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI, Type } from "@google/genai";
import AdmZip from "adm-zip";

// Load environment variables
dotenv.config();

const app = express();
const PORT = 3000;

app.use(express.json());

// Helper to detect placeholder, empty or mock Gemini API keys
function isPlaceholderKey(key: string | undefined): boolean {
  if (!key) return true;
  const k = key.trim();
  return (
    k === "" ||
    k === "MY_GEMINI_API_KEY" ||
    k === "MOCK_KEY" ||
    k.startsWith("YOUR_") ||
    k.startsWith("MY_") ||
    k.includes("placeholder")
  );
}

function getEffectiveApiKey(req: any): string | undefined {
  const customKey = req.headers["x-gemini-key"] || req.headers["x-gemini-api-key"];
  if (customKey && typeof customKey === "string" && !isPlaceholderKey(customKey)) {
    return customKey;
  }
  return process.env.GEMINI_API_KEY;
}

// Get Gemini client dynamically (supports per-request custom keys)
function getGeminiClient(apiKey: string | undefined): GoogleGenAI {
  const finalKey = isPlaceholderKey(apiKey) ? "MOCK_KEY" : (apiKey as string);
  return new GoogleGenAI({
    apiKey: finalKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      }
    }
  });
}

// Robust wrapper around generateContent with transient error retries and model fallbacks
async function generateContentWithFallback(
  client: GoogleGenAI,
  params: {
    model: string;
    contents: string | any[];
    config?: any;
  }
) {
  const modelsToTry = [params.model, "gemini-flash-latest", "gemini-3.1-flash-lite"];
  // Filter out any empty, undefined, or duplicated model names
  const uniqueModels = Array.from(new Set(modelsToTry.filter(Boolean)));
  let lastError: any = null;

  for (const modelName of uniqueModels) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        console.log(`[Gemini API] Attempting generateContent using model: ${modelName} (attempt ${attempt}/2)`);
        const response = await client.models.generateContent({
          ...params,
          model: modelName,
        });
        return response;
      } catch (err: any) {
        lastError = err;
        console.log(`[Gemini API Info] Model ${modelName} (attempt ${attempt}) did not respond: ${err?.message || String(err)}`);
        
        // Wait briefly before retrying the same model if it looks like a transient error
        const isTransient = 
          err?.status === "UNAVAILABLE" || 
          err?.code === 503 || 
          err?.status === 503 ||
          (err?.message && (
            err.message.includes("503") || 
            err.message.includes("high demand") || 
            err.message.includes("UNAVAILABLE") || 
            err.message.includes("RESOURCE_EXHAUSTED") || 
            err.message.includes("429") ||
            err.message.includes("rate limit")
          ));
          
        if (isTransient && attempt < 2) {
          // Retry the same model after a delay
          await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
        } else {
          // If it's not transient, or we exhausted attempts for this model, break and try the next model fallback
          break;
        }
      }
    }
  }
  throw lastError;
}

// Ensure server time is readable by client if needed
app.get("/api/server-time", (req, res) => {
  res.json({ time: new Date().toISOString() });
});

// AI Prioritization Endpoint
app.post("/api/ai/prioritize", async (req, res) => {
  const { tasks } = req.body;
  if (!tasks || !Array.isArray(tasks)) {
    return res.status(400).json({ error: "Tasks list is required and must be an array" });
  }

  const getFallbackPrioritizedTasks = () => {
    return tasks.map(t => {
      const hasDeadlineSoon = t.deadline ? (new Date(t.deadline).getTime() - Date.now() < 24 * 60 * 60 * 1000) : false;
      const fallbackPriority = hasDeadlineSoon ? "Critical" : (t.priority || "Medium");
      const urgencyScore = hasDeadlineSoon ? 95 : (t.priority === "High" ? 80 : 50);
      return {
        ...t,
        priority: fallbackPriority,
        aiUrgencyScore: urgencyScore,
        aiReason: `Prioritized via local scheduling engine. ${hasDeadlineSoon ? "Due within 24 hours!" : "Standard schedule prioritization."}`
      };
    });
  };

  try {
    const apiKey = getEffectiveApiKey(req);
    const client = getGeminiClient(apiKey);

    if (isPlaceholderKey(apiKey)) {
      return res.json({ tasks: getFallbackPrioritizedTasks() });
    }

    const currentLocalTime = new Date().toISOString();
    const prompt = `You are the core prioritization engine for "Last-Minute Life Saver".
Analyze the following user tasks (current time is ${currentLocalTime}):
${JSON.stringify(tasks, null, 2)}

Re-prioritize each task by calculating a dynamic Urgency Score (0 to 100) based on:
1. Deadline proximity (very high weight; tasks due today/tomorrow should have an urgency above 80).
2. Importance / Original Priority level.
3. Category nature (e.g. Finance/Bills or Meetings have immediate real-world consequences).

Return a JSON array containing the exact tasks updated with:
- "priority": must be "Critical", "High", "Medium", or "Low"
- "aiUrgencyScore": integer from 0 to 100
- "aiReason": a short, encouraging, actionable 1-sentence instruction (e.g. "Due in 3 hours. Put down everything else and complete this first!")

Make sure to preserve their original "id", "title", "description", "category", "deadline", and "status" properties.`;

    const response = await generateContentWithFallback(client, {
      model: "gemini-3.5-flash",
      contents: prompt,
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            tasks: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  id: { type: Type.STRING },
                  title: { type: Type.STRING },
                  description: { type: Type.STRING },
                  category: { type: Type.STRING },
                  deadline: { type: Type.STRING },
                  status: { type: Type.STRING },
                  priority: { type: Type.STRING, description: "Must be Critical, High, Medium, or Low" },
                  aiUrgencyScore: { type: Type.INTEGER, description: "Urgency score from 0 to 100" },
                  aiReason: { type: Type.STRING, description: "1-sentence urgency reason" }
                },
                required: ["id", "title", "priority", "aiUrgencyScore", "aiReason"]
              }
            }
          },
          required: ["tasks"]
        }
      }
    });

    const parsed = JSON.parse(response.text || "{}");
    res.json(parsed);
  } catch (error: any) {
    console.log(`[Gemini API Fallback] Prioritize API activated local engine: ${error?.message || String(error)}`);
    res.json({ 
      tasks: getFallbackPrioritizedTasks(),
      _notice: "Gemini API rate limit or quota exceeded. Smooth local fallback activated." 
    });
  }
});

// AI Planner Endpoint
app.post("/api/ai/planner", async (req, res) => {
  const { prompt } = req.body;
  if (!prompt) {
    return res.status(400).json({ error: "Prompt is required" });
  }

  const getFallbackPlans = (isApiError = false) => {
    const currentYear = new Date().getFullYear();
    const currentMonth = String(new Date().getMonth() + 1).padStart(2, '0');
    const currentDay = String(new Date().getDate()).padStart(2, '0');
    const baseDate = `${currentYear}-${currentMonth}-${currentDay}`;
    
    const fallbackPlans = [
      {
        title: "Complete Urgent Bill Payment",
        category: "Finance",
        deadline: `${baseDate}T23:00:00`,
        priority: "Critical",
        estimatedEffort: "15 mins",
        reasoning: "Electricity/bill payments processed tonight to avoid service charges."
      },
      {
        title: "Study & Revise Assignment Material",
        category: "Study",
        deadline: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().split('T')[0] + "T14:00:00",
        priority: "High",
        estimatedEffort: "2 hours",
        reasoning: "Get this assignment completed comfortably before tomorrow afternoon."
      },
      {
        title: "Prepare Interview Portfolio & Notes",
        category: "Work",
        deadline: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString().split('T')[0] + "T10:00:00",
        priority: "Medium",
        estimatedEffort: "3 hours",
        reasoning: "Organize files and run mock interview questions prior to Friday morning."
      }
    ];

    const message = isApiError
      ? "AI Planner local fallback activated (API key quota exceeded or server error. Providing beautiful local layout schedule)."
      : "AI Planner fallback initialized. (Gemini key missing, providing beautiful default blueprint schedule).";

    return { plans: fallbackPlans, message };
  };

  try {
    const apiKey = getEffectiveApiKey(req);
    const client = getGeminiClient(apiKey);

    if (isPlaceholderKey(apiKey)) {
      return res.json(getFallbackPlans(false));
    }

    const currentLocalTime = new Date().toISOString();
    const aiPrompt = `You are the master scheduling mind of "Last-Minute Life Saver".
A user has expressed their current hectic state or upcoming deadlines in natural language:
"${prompt}"

Based on this text, create a structured schedule. The current reference time is ${currentLocalTime}.
For any deadlines mentioned (e.g. "tonight", "tomorrow at 2pm", "Friday morning", "next Monday"):
- Calculate their actual target ISO-8601 date-time format relative to the reference time.
- Categorize into one of: "Study", "Work", "Personal", "Finance", "Health", "Meetings", "Projects".
- Assign a priority level: "Critical", "High", "Medium", "Low".
- Suggest an estimated effort (e.g. "30 mins", "2 hours").
- Provide a brief logical explanation ("reasoning") why this slot and priority were chosen.

Provide a JSON object containing:
1. "plans": An array of proposed task objects.
2. "message": A 1-2 sentence warm, reassuring summary explaining how the AI organized their chaos.`;

    const response = await generateContentWithFallback(client, {
      model: "gemini-3.5-flash",
      contents: aiPrompt,
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            plans: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  title: { type: Type.STRING },
                  category: { type: Type.STRING },
                  deadline: { type: Type.STRING, description: "ISO 8601 string representing deadline" },
                  priority: { type: Type.STRING, description: "Critical, High, Medium, or Low" },
                  estimatedEffort: { type: Type.STRING, description: "e.g. '30 mins', '2 hours'" },
                  reasoning: { type: Type.STRING, description: "Why scheduled this way" }
                },
                required: ["title", "category", "deadline", "priority", "estimatedEffort", "reasoning"]
              }
            },
            message: { type: Type.STRING }
          },
          required: ["plans", "message"]
        }
      }
    });

    const parsed = JSON.parse(response.text || "{}");
    res.json(parsed);
  } catch (error: any) {
    console.log(`[Gemini API Fallback] Planner API activated local engine: ${error?.message || String(error)}`);
    res.json(getFallbackPlans(true));
  }
});

// Voice Assistant Endpoint
app.post("/api/ai/voice", async (req, res) => {
  const { transcript, tasks } = req.body;
  if (!transcript) {
    return res.status(400).json({ error: "Voice transcript is required" });
  }

  const getFallbackVoiceAction = () => {
    const text = transcript.toLowerCase();
    let action = "UNKNOWN";
    let payload: any = null;
    let replyMessage = `Received voice command: "${transcript}". Let me help you handle this!`;

    if (text.includes("add task") || text.includes("create task") || text.includes("remind me to")) {
      action = "ADD_TASK";
      const cleanTitle = transcript.replace(/add task|create task|remind me to/i, "").trim();
      payload = {
        title: cleanTitle || "New Voice Task",
        category: "Personal",
        priority: text.includes("high") ? "High" : "Medium",
        deadline: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
      };
      replyMessage = `I've prepared a new task for you: "${payload.title}" with standard priority.`;
    } else if (text.includes("complete") || text.includes("done") || text.includes("finish")) {
      action = "COMPLETE_TASK";
      replyMessage = "Which task would you like to mark as complete? Try saying 'complete [task name]'.";
    } else if (text.includes("urgent") || text.includes("what's urgent") || text.includes("what is urgent")) {
      action = "URGENCY_INFO";
      replyMessage = "Looking at your schedule, you have a couple of deadlines approaching soon. Let's focus on the Critical task first!";
    } else if (text.includes("plan") || text.includes("schedule") || text.includes("organize")) {
      action = "PLAN";
      replyMessage = "I am ready to help organize your schedule. Let me run a planner session for you!";
    }

    return { action, payload, replyMessage };
  };

  try {
    const apiKey = getEffectiveApiKey(req);
    const client = getGeminiClient(apiKey);

    if (isPlaceholderKey(apiKey)) {
      return res.json(getFallbackVoiceAction());
    }

    const currentLocalTime = new Date().toISOString();
    const voicePrompt = `You are the intelligence of the Voice Assistant of "Last-Minute Life Saver".
The user spoke a command, and it was transcribed as:
"${transcript}"

The user's current task list is:
${JSON.stringify(tasks || [], null, 2)}

Analyze the transcript and determine the user's intent. Return the correct structured action:
1. "action": One of:
   - "ADD_TASK": If the user wants to create/add a task.
   - "COMPLETE_TASK": If the user wants to finish/mark a task complete.
   - "PLAN": If the user wants to organize, outline, or build a daily plan.
   - "URGENCY_INFO": If the user is asking what's urgent, what they should do next, or checking deadlines.
   - "UNKNOWN": If the voice query is conversational or unrelated.
2. "payload": Optional payload based on action:
   - For "ADD_TASK": { "title": string, "category": string, "priority": "Critical"|"High"|"Medium"|"Low", "deadline": "ISO-string relative to ${currentLocalTime}" }
   - For "COMPLETE_TASK": { "taskId": string } - attempt to match a title in the current tasks, and return its id.
3. "replyMessage": A clean, concise, human-like voice-synthesizer-friendly spoken response (max 2 sentences) describing what you did or how you answered. Keep it motivating!`;

    const response = await generateContentWithFallback(client, {
      model: "gemini-3.5-flash",
      contents: voicePrompt,
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            action: { type: Type.STRING, description: "ADD_TASK, COMPLETE_TASK, PLAN, URGENCY_INFO, or UNKNOWN" },
            payload: {
              type: Type.OBJECT,
              properties: {
                title: { type: Type.STRING },
                category: { type: Type.STRING },
                priority: { type: Type.STRING },
                deadline: { type: Type.STRING },
                taskId: { type: Type.STRING }
              }
            },
            replyMessage: { type: Type.STRING }
          },
          required: ["action", "replyMessage"]
        }
      }
    });

    const parsed = JSON.parse(response.text || "{}");
    res.json(parsed);
  } catch (error: any) {
    console.log(`[Gemini API Fallback] Voice API activated local engine: ${error?.message || String(error)}`);
    res.json({
      ...getFallbackVoiceAction(),
      _notice: "Gemini API rate limit or quota exceeded. Smooth local fallback activated."
    });
  }
});

// AI Recommendations Endpoint
app.post("/api/ai/recommendations", async (req, res) => {
  const getFallbackRecommendations = () => {
    return [
      {
        title: "Focus Goldilocks Zone",
        description: "Based on previous completions, you are most productive between 9:00 AM and 11:30 AM. Schedule your Critical study/work tasks during this window tomorrow.",
        type: "timing"
      },
      {
        title: "Preventing Deadline Cascade",
        description: "You have 2 items due within the next 48 hours. We recommend splitting 'Study' tasks into 25-minute Pomodoro sprints followed by a 5-minute hydration break.",
        type: "strategy"
      },
      {
        title: "Hydration & Health Catalyst",
        description: "Your Water Intake habit streak is at 3 days. Drinking a glass of water right before tackling tough Work milestones increases sustained cognitive focus by up to 14%!",
        type: "habit"
      }
    ];
  };

  try {
    const { tasks, habits, goals } = req.body;

    const apiKey = getEffectiveApiKey(req);
    const client = getGeminiClient(apiKey);

    if (isPlaceholderKey(apiKey)) {
      return res.json({ recommendations: getFallbackRecommendations() });
    }

    const systemPrompt = `You are a high-performance cognitive psychologist and executive assistant coaching a high-stress user of "Last-Minute Life Saver".
Analyze their database metrics to output 3 highly strategic, hyper-personalized, encouraging tips:
- Tasks database: ${JSON.stringify(tasks || [], null, 2)}
- Habits database: ${JSON.stringify(habits || [], null, 2)}
- Goals database: ${JSON.stringify(goals || [], null, 2)}

Provide recommendations structured as a JSON object with a "recommendations" array.
Each recommendation has:
- "title": Captivating, positive, action-focused title (e.g. "The 9 AM Focus Window", "Urgent Milestone Triage")
- "description": 2-sentence encouraging, scientific coaching advice based on their exact items, advising them how to sequence tasks, split milestones, leverage active habit streaks, or rest.
- "type": "timing", "strategy", "habit", or "focus"`;

    const response = await generateContentWithFallback(client, {
      model: "gemini-3.5-flash",
      contents: systemPrompt,
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            recommendations: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  title: { type: Type.STRING },
                  description: { type: Type.STRING },
                  type: { type: Type.STRING, description: "timing, strategy, habit, or focus" }
                },
                required: ["title", "description", "type"]
              }
            }
          },
          required: ["recommendations"]
        }
      }
    });

    const parsed = JSON.parse(response.text || "{}");
    res.json(parsed);
  } catch (error: any) {
    console.log(`[Gemini API Fallback] Recommendations API activated local engine: ${error?.message || String(error)}`);
    res.json({ 
      recommendations: getFallbackRecommendations(),
      _notice: "Gemini API rate limit or quota exceeded. Smooth local fallback activated."
    });
  }
});

// AI Soundscape Generator Endpoint
app.post("/api/ai/audio-generator", async (req, res) => {
  const { prompt } = req.body;
  if (!prompt) {
    return res.status(400).json({ error: "Prompt is required" });
  }

  const getFallbackAudio = () => {
    const text = prompt.toLowerCase();
    let volumeRain = 0, volumeFire = 0, volumeWaves = 0, volumeDrone = 40, volumeBinaural = 20;
    let frequency = 432;
    let droneType = "triangle";
    let explanation = "Synthesized custom local soundscape utilizing core acoustic oscillators.";

    if (text.includes("rain") || text.includes("storm") || text.includes("thunder") || text.includes("shower")) {
      volumeRain = 75;
      explanation = "A calming rainy ambiance paired with deep grounding focus vibrations.";
    }
    if (text.includes("fire") || text.includes("camp") || text.includes("wood") || text.includes("cabin") || text.includes("crackle")) {
      volumeFire = 60;
      explanation = "Cozy crackling campfire elements layered with organic resonance.";
    }
    if (text.includes("ocean") || text.includes("wave") || text.includes("sea") || text.includes("beach") || text.includes("water")) {
      volumeWaves = 80;
      explanation = "Paced rhythmic ocean swells mixed with high-contrast cognitive focus tones.";
    }
    if (text.includes("deep") || text.includes("space") || text.includes("cosmic") || text.includes("drone") || text.includes("star")) {
      volumeDrone = 80;
      frequency = 220;
      droneType = "sine";
      explanation = "Deep celestial space hum tuned to study pitch for ultra-hyper-focus.";
    }
    if (text.includes("heal") || text.includes("meditat") || text.includes("zen") || text.includes("calm")) {
      frequency = 528;
      volumeBinaural = 40;
      explanation = "Zen-like 528Hz Solfeggio frequency and calming binaural beats for cognitive centering.";
    }

    return {
      volumeRain,
      volumeFire,
      volumeWaves,
      volumeDrone,
      volumeBinaural,
      frequency,
      droneType,
      explanation
    };
  };

  try {
    const apiKey = getEffectiveApiKey(req);
    const client = getGeminiClient(apiKey);

    if (isPlaceholderKey(apiKey)) {
      return res.json(getFallbackAudio());
    }

    const aiPrompt = `You are a professional audio designer and neural acoustics AI for "Aura Studio".
Given the user's focus mood or prompt:
"${prompt}"

Design a premium, custom focus soundscape by configuring the 5 mixer channels (Rain, Campfire, Ocean, Drone, Binaural) and oscillator frequency:
- "volumeRain" (integer 0 to 100): Volume of soft falling rain white/pink noise.
- "volumeFire" (integer 0 to 100): Volume of wooden logs popping and cozy campfire crackling.
- "volumeWaves" (integer 0 to 100): Volume of slow LFO breathing ocean waves.
- "volumeDrone" (integer 0 to 100): Volume of steady, grounding, meditative synthesizer drone hum.
- "volumeBinaural" (integer 0 to 100): Volume of detuned stereo Alpha/Theta brainwave waves.
- "frequency" (number): Drone frequency in Hz. Must be one of Solfeggio or study frequencies: 136.1 (harmonic ohm), 220.0 (A3 study pitch), 432.0 (cosmic relaxation), 528.0 (transformation/DNA), 639.0 (peaceful heart), or 852.0 (intuition).
- "droneType" (string): Oscillator wave type, must be "sine", "triangle", "sawtooth", or "square".
- "explanation" (string): A short, elegant, poetic 1-sentence explanation of how this custom synthesis layout matches their request (e.g. "Grounding 432Hz carrier waves mixed with organic fire logs and heavy rainfall to envelope you in warmth while you code.").`;

    const response = await generateContentWithFallback(client, {
      model: "gemini-3.5-flash",
      contents: aiPrompt,
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            volumeRain: { type: Type.INTEGER },
            volumeFire: { type: Type.INTEGER },
            volumeWaves: { type: Type.INTEGER },
            volumeDrone: { type: Type.INTEGER },
            volumeBinaural: { type: Type.INTEGER },
            frequency: { type: Type.NUMBER },
            droneType: { type: Type.STRING, description: "sine, triangle, sawtooth, or square" },
            explanation: { type: Type.STRING }
          },
          required: ["volumeRain", "volumeFire", "volumeWaves", "volumeDrone", "volumeBinaural", "frequency", "droneType", "explanation"]
        }
      }
    });

    const parsed = JSON.parse(response.text || "{}");
    res.json(parsed);
  } catch (error: any) {
    console.log(`[Gemini API Fallback] Audio generator API activated local engine: ${error?.message || String(error)}`);
    res.json({
      ...getFallbackAudio(),
      _notice: "Gemini API rate limit or quota exceeded. Smooth local fallback activated."
    });
  }
});

// Endpoint to dynamically bundle the project source code as a ZIP archive
app.get("/api/project/download-zip", (req, res) => {
  try {
    const zip = new AdmZip();
    const rootDir = process.cwd();

    function addDirectoryToZip(dirPath: string, zipPathPrefix = "") {
      const items = fs.readdirSync(dirPath);
      for (const item of items) {
        // Skip node_modules, dist, git directories and local temporary caches
        if (
          item === "node_modules" ||
          item === "dist" ||
          item === ".git" ||
          item === ".github" ||
          item === ".cache" ||
          item === ".npm"
        ) {
          continue;
        }
        const fullPath = path.join(dirPath, item);
        const relativeZipPath = zipPathPrefix ? path.join(zipPathPrefix, item) : item;
        const stat = fs.statSync(fullPath);
        if (stat.isDirectory()) {
          addDirectoryToZip(fullPath, relativeZipPath);
        } else {
          zip.addLocalFile(fullPath, zipPathPrefix);
        }
      }
    }

    addDirectoryToZip(rootDir);
    const zipBuffer = zip.toBuffer();

    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", "attachment; filename=aura_acoustics_project.zip");
    res.send(zipBuffer);
  } catch (error: any) {
    console.error("Error creating zip archive:", error);
    res.status(500).json({ error: "Failed to generate ZIP archive of the project." });
  }
});

// Serve static assets / Vite middleware
async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
