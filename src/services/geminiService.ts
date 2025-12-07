import { GoogleGenerativeAI, HarmCategory, HarmBlockThreshold } from "@google/generative-ai";
import { AnalysisResult, Plan, BodyType, UserProfile, Exercise, Meal } from "../types";

// =========================================================================================
// 🚀 ESTRATÉGIA DE ROTAÇÃO DE CHAVES
// =========================================================================================
const EXTRA_KEYS = [
    "AIzaSyCayP_58kporXgSNCIrbH5BzHu5kXdKfpw",
    "AQ.Ab8RN6LOeorMJMHauwVh4WkOeBrE-lQi_H3laMuchajQ7Zu83A"
];

const getApiKey = () => {
  // @ts-ignore
  if (typeof process !== 'undefined' && process.env && process.env.API_KEY) {
    // @ts-ignore
    return process.env.API_KEY;
  }
  // @ts-ignore
  if (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_API_KEY) {
    // @ts-ignore
    return import.meta.env.VITE_API_KEY;
  }
  // Fallback se não tiver env
  return EXTRA_KEYS[0];
};

const ALL_KEYS = [getApiKey(), ...EXTRA_KEYS].filter(k => k && k.length > 5);

const getRandomClient = () => {
    if (ALL_KEYS.length === 0) throw new Error("Nenhuma API Key configurada.");
    const randomKey = ALL_KEYS[Math.floor(Math.random() * ALL_KEYS.length)];
    return new GoogleGenerativeAI(randomKey);
};

const cleanJson = (text: string) => {
    return text.replace(/```json/g, '').replace(/```/g, '').trim();
};

async function callGeminiWithRetry<T>(operation: (client: GoogleGenerativeAI) => Promise<T>, retries = 3): Promise<T> {
    let lastError;
    
    for (let i = 0; i < retries; i++) {
        try {
            const client = getRandomClient();
            return await operation(client);
        } catch (error: any) {
            lastError = error;
            console.warn(`Tentativa ${i + 1} falhou.`, error.message);
            if (error.message?.includes('429') || error.message?.includes('exhausted')) {
                await new Promise(r => setTimeout(r, 1000 * (i + 1))); 
                continue; 
            }
            throw error; 
        }
    }
    throw lastError;
}

export const fileToGenerativePart = async (file: File): Promise<string> => {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const base64String = reader.result as string;
      const base64Data = base64String.split(',')[1];
      resolve(base64Data);
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
};

export const analyzeImage = async (base64Image: string, mimeType: string, lang: string = 'pt'): Promise<AnalysisResult> => {
  return callGeminiWithRetry(async (genAI) => {
      const model = genAI.getGenerativeModel({ 
          model: 'gemini-1.5-flash',
          safetySettings: [
            { category: HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT, threshold: HarmBlockThreshold.BLOCK_NONE },
            { category: HarmCategory.HARM_CATEGORY_HARASSMENT, threshold: HarmBlockThreshold.BLOCK_NONE },
            { category: HarmCategory.HARM_CATEGORY_HATE_SPEECH, threshold: HarmBlockThreshold.BLOCK_NONE },
            { category: HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT, threshold: HarmBlockThreshold.BLOCK_NONE },
          ]
      });

      const prompt = `
        Analyze this body for fitness planning. Return a valid JSON Object strictly matching this structure:
        {
          "bodyType": "Ectomorph" | "Mesomorph" | "Endomorph" | "Unknown",
          "estimatedBodyFat": number,
          "postureNotes": "string (in Portuguese)",
          "focusAreas": ["string", "string"],
          "recommendationSummary": "string (in Portuguese, 2 sentences)"
        }
      `;

      const result = await model.generateContent([
          prompt,
          { inlineData: { mimeType, data: base64Image } }
      ]);

      const response = result.response;
      const text = response.text();
      return JSON.parse(cleanJson(text)) as AnalysisResult;
  });
};

export const generatePlan = async (analysis: AnalysisResult, userProfile: UserProfile): Promise<Plan> => {
  const birthYear = parseInt(userProfile.birthDate.split('/')[2] || "1990");
  const age = new Date().getFullYear() - birthYear;
  
  let bmr = 0;
  if (userProfile.gender === 'male') {
      bmr = 88.362 + (13.397 * userProfile.weight) + (4.799 * userProfile.height) - (5.677 * age);
  } else {
      bmr = 447.593 + (9.247 * userProfile.weight) + (3.098 * userProfile.height) - (4.330 * age);
  }

  const multipliers: any = {
      'sedentary': 1.2, 'light': 1.375, 'moderate': 1.55, 'active': 1.725, 'athlete': 1.9
  };
  const tdee = Math.round(bmr * (multipliers[userProfile.activityLevel] || 1.2));
  const isCutting = analysis.estimatedBodyFat > 20;
  const targetCalories = isCutting ? tdee - 500 : tdee + 300;

  const systemPrompt = `
    You are an elite fitness coach AI. Create a JSON 1-week plan.
    USER: ${userProfile.name}, ${age}y, ${userProfile.gender}, ${userProfile.weight}kg, ${userProfile.height}cm.
    LOCATION: ${userProfile.state}, ${userProfile.country}.
    MEDICAL: ${userProfile.medicalConditions || "None"}.
    DIETARY: ${userProfile.dietaryRestrictions || "None"}.
    CALCS: BMR ${Math.round(bmr)}, TDEE ${tdee}, TARGET ${targetCalories} kcal.
    
    Format:
    {
      "id": "plan_1", "goal": "string", "goals": ["string"], "durationDays": 50, "summary": "string",
      "dailyPlans": [
        {
          "day": 1, "workoutFocus": "string", "durationMin": number, "totalCalories": number,
          "exercises": [{ "name": "string", "sets": number, "reps": "string", "notes": "string" }],
          "meals": [{ "name": "string", "items": ["string"], "calories": number, "protein": number, "carbs": number, "fats": number }]
        }
      ]
    }
  `;

  return callGeminiWithRetry(async (genAI) => {
      const model = genAI.getGenerativeModel({ model: 'gemini-1.5-flash', generationConfig: { responseMimeType: "application/json" } });
      const result = await model.generateContent(systemPrompt);
      const text = result.response.text();
      return JSON.parse(cleanJson(text)) as Plan;
  });
};

export const sendChatMessage = async (history: {role: string, content: string}[], newMessage: string): Promise<string> => {
    return callGeminiWithRetry(async (genAI) => {
        const model = genAI.getGenerativeModel({ model: 'gemini-1.5-flash' });
        const historyGoogle = history.map(h => ({ role: h.role, parts: [{ text: h.content }] }));
        const chat = model.startChat({ history: historyGoogle });
        const result = await chat.sendMessage(newMessage);
        return result.response.text();
    });
};

export const swapExercise = async (currentExercise: Exercise, profile: UserProfile, focus: string): Promise<Exercise> => {
    const prompt = `Suggest a substitute exercise for "${currentExercise.name}" (${focus}). Keep same muscle group. JSON.`;
    return callGeminiWithRetry(async (genAI) => {
        const model = genAI.getGenerativeModel({ model: 'gemini-1.5-flash', generationConfig: { responseMimeType: "application/json" } });
        const result = await model.generateContent(prompt);
        return JSON.parse(cleanJson(result.response.text())) as Exercise;
    });
};

export const generateExerciseVisual = async (exerciseName: string): Promise<string> => {
    return `https://source.unsplash.com/800x600/?fitness,${encodeURIComponent(exerciseName)}`;
};

export const regenerateMeal = async (currentMeal: Meal, profile: UserProfile): Promise<Meal> => {
    const prompt = `Replace meal: ${currentMeal.name} (${currentMeal.calories}kcal). JSON.`;
    return callGeminiWithRetry(async (genAI) => {
        const model = genAI.getGenerativeModel({ model: 'gemini-1.5-flash', generationConfig: { responseMimeType: "application/json" } });
        const result = await model.generateContent(prompt);
        return JSON.parse(cleanJson(result.response.text())) as Meal;
    });
};

export const regenerateWorkout = async (day: number, currentFocus: string, profile: UserProfile): Promise<any> => {
    const prompt = `Regenerate workout Day ${day} (${currentFocus}). JSON.`;
    return callGeminiWithRetry(async (genAI) => {
        const model = genAI.getGenerativeModel({ model: 'gemini-1.5-flash', generationConfig: { responseMimeType: "application/json" } });
        const result = await model.generateContent(prompt);
        return JSON.parse(cleanJson(result.response.text()));
    });
};

export const analyzeFoodImage = async (base64: string, mimeType: string): Promise<Meal> => {
    return callGeminiWithRetry(async (genAI) => {
        const model = genAI.getGenerativeModel({ model: 'gemini-1.5-flash', generationConfig: { responseMimeType: "application/json" } });
        const result = await model.generateContent([
            "Identify food and calculate macros. JSON.",
            { inlineData: { mimeType, data: base64 } }
        ]);
        return JSON.parse(cleanJson(result.response.text())) as Meal;
    });
};

export const analyzeWorkoutVideo = async (base64: string, mimeType: string, exerciseName: string): Promise<string> => {
     return callGeminiWithRetry(async (genAI) => {
        const model = genAI.getGenerativeModel({ 
            model: 'gemini-1.5-flash',
            safetySettings: [{ category: HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT, threshold: HarmBlockThreshold.BLOCK_NONE }]
        });
        const result = await model.generateContent([
            `Analyze this user performing ${exerciseName}. Give 3 specific technical corrections in Portuguese.`,
            { inlineData: { mimeType, data: base64 } }
        ]);
        return result.response.text() || "Não foi possível analisar.";
    });
};