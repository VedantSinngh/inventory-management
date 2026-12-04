/**
 * Validate that all required environment variables are set
 * Fail fast if critical env vars are missing to prevent silent failures
 * Provides secure defaults for optional variables
 */
export const validateEnv = () => {
  const nodeEnv = process.env.NODE_ENV || 'development';
  
  // Required environment variables in ALL environments
  const required = {
    'JWT_SECRET': {
      minLength: 32,
      description: 'JWT signing secret (min 32 chars)'
    },
    'MONGO_URI': {
      pattern: /^mongodb(\+srv)?:\/\/.+/,
      description: 'MongoDB connection string'
    }
  };

  // Optional environment variables with defaults
  const optional = {
    'NODE_ENV': { default: 'development' },
    'PORT': { default: '5000' },
    'CORS_ORIGIN': { default: 'http://localhost:5173' }, // comma-separated list allowed
    'SOCKET_IO_CORS_ORIGIN': { default: null }, // optional, merged with CORS_ORIGIN
    'CORS_ORIGIN_REGEX': { default: null },
    'TRUST_PROXY': { default: null },
    'FRONTEND_URL': { default: 'http://localhost:5173' },
    'JWT_EXPIRES_IN': { default: '30d' },
    'MAPS_PROVIDER': { default: 'osm' },
    'LLM_PROVIDER': { default: 'groq' },
    'LLM_MODEL': { default: 'openai/gpt-oss-120b' },
    'LLM_ENDPOINT': { default: 'https://api.groq.com/openai/v1' },
    'LOG_LEVEL': { default: 'info' },
    'REDIS_URL': { default: null },
    'SMTP_HOST': { default: 'smtp.gmail.com' },
    'SMTP_PORT': { default: '587' },
    'SMTP_USER': { default: null },
    'SMTP_PASS': { default: null },
    'EMAIL_FROM': { default: null },
    'SENDGRID_API_KEY': { default: null },
    'SENDGRID_FROM_EMAIL': { default: null },
    'MAPBOX_API_KEY': { default: null },
    'GOOGLE_MAPS_API_KEY': { default: null },
    'REPLENISHMENT_MAX_PRODUCTS': { default: '10' },
    'REPLENISHMENT_MODEL': { default: 'openai/gpt-oss-120b' },
    'ML_SERVICE_URL': { default: null }, // Python forecasting service; unset = statistical methods only
    'ML_API_KEY': { default: null },
    'ML_TIMEOUT_MS': { default: '8000' },
    'ML_DRIFT_TIMEOUT_MS': { default: '90000' },
    'DRIFT_CRON': { default: '0 3 * * *' }
  };

  const missingVars = [];
  const invalidVars = [];

  // Validate global required variables
  Object.entries(required).forEach(([varName, config]) => {
    const value = process.env[varName];
    
    if (!value) {
      missingVars.push(`${varName} - ${config.description}`);
      return;
    }

    // Validate minimum length
    if (config.minLength && value.length < config.minLength) {
      invalidVars.push(`${varName} must be at least ${config.minLength} characters`);
    }

    // Validate pattern
    if (config.pattern && !config.pattern.test(value)) {
      invalidVars.push(`${varName} has invalid format`);
    }

    // Prevent weak defaults
    if (varName === 'JWT_SECRET' && (value === 'secret' || value === 'your-secret-key')) {
      invalidVars.push('JWT_SECRET is using a default/weak value');
    }
  });

  // Apply defaults for optional variables so we can reference them in conditional checks
  Object.entries(optional).forEach(([varName, config]) => {
    if (!process.env[varName] && config.default !== null) {
      process.env[varName] = config.default;
    }
  });

  // Conditional Required Rules:
  
  const warnings = [];

  // 1. Production-only rules
  if (process.env.NODE_ENV === 'production') {
    // SMTP: emailService already degrades gracefully (logs a warning, emails are not sent),
    // so missing credentials should not stop the API from booting.
    ['SMTP_USER', 'SMTP_PASS'].forEach(field => {
      if (!process.env[field]) {
        warnings.push(`${field} not set - verification/reset emails will NOT be sent`);
      }
    });

    // CORS: at least one real (non-localhost) frontend origin, or a regex, must be configured.
    const origins = `${process.env.CORS_ORIGIN || ''},${process.env.SOCKET_IO_CORS_ORIGIN || ''}`
      .split(',').map(s => s.trim()).filter(Boolean);
    const hasPublicOrigin = origins.some(o => !/localhost|127\.0\.0\.1/.test(o));
    if (!hasPublicOrigin && !process.env.CORS_ORIGIN_REGEX) {
      invalidVars.push('CORS_ORIGIN must include your deployed frontend origin (e.g. https://your-app.vercel.app) in production');
    }

    if (!process.env.FRONTEND_URL || process.env.FRONTEND_URL.includes('localhost')) {
      warnings.push('FRONTEND_URL points to localhost - links in emails will be wrong');
    }
  }

  // 2. LLM_API_KEY: the replenishment agent falls back to a deterministic rule-based
  //    planner and alert descriptions fall back to templates when no LLM is configured,
  //    so a missing key is a warning, not a boot failure.
  const llmProvider = (process.env.LLM_PROVIDER || '').toLowerCase();
  const requiresLlmKey = ['openai', 'anthropic', 'groq'].includes(llmProvider);
  if (requiresLlmKey && !process.env.LLM_API_KEY) {
    warnings.push(`LLM_API_KEY not set for LLM_PROVIDER='${llmProvider}' - AI features use rule-based fallbacks`);
  }

  warnings.forEach(w => console.warn(`⚠️  ${w}`));

  // Report errors
  if (missingVars.length > 0 || invalidVars.length > 0) {
    let errorMsg = '\n❌ ENVIRONMENT VALIDATION FAILED:\n';
    if (missingVars.length > 0) {
      errorMsg += '\nMissing required variables:\n';
      missingVars.forEach(v => errorMsg += `  • ${v}\n`);
    }
    if (invalidVars.length > 0) {
      errorMsg += '\nInvalid environment variables:\n';
      invalidVars.forEach(v => errorMsg += `  • ${v}\n`);
    }
    errorMsg += '\nPlease configure these variables and try again.\n';
    throw new Error(errorMsg);
  }

  // Log environment info
  console.log('\n✅ Environment Validation Successful');
  console.log(`   Node Environment: ${process.env.NODE_ENV}`);
  console.log(`   Server Port: ${process.env.PORT}`);
  console.log(`   CORS Origin: ${process.env.CORS_ORIGIN}`);
  console.log(`   Maps Provider: ${process.env.MAPS_PROVIDER}`);
  console.log(`   LLM Provider: ${process.env.LLM_PROVIDER}`);
  if (process.env.SMTP_USER) {
    console.log(`   Email Service: SMTP configured (${process.env.SMTP_HOST})`);
  } else {
    console.log(`   Email Service: SMTP credentials not set (Development console mode)`);
  }
  if (process.env.REDIS_URL) {
    console.log(`   Cache: Redis configured`);
  }
  console.log('');
};
