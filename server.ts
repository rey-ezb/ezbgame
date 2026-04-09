import express from 'express';
import { Server } from 'socket.io';
import http from 'http';
import path from 'path';

const MAP_WIDTH = 1200;
const MAP_HEIGHT = 1200;
const PLAYER_RADIUS = 15;
const SNAKE_RADIUS = 20;
const PLAYER_SPEED = 300; // pixels per second
const SNAKE_SPEED = 180; // pixels per second
const SIMULATION_TICK_RATE = 30; // Server-side gameplay stays responsive
const SIMULATION_TICK_MS = 1000 / SIMULATION_TICK_RATE;
const SNAPSHOT_RATE = 30; // Keep gameplay visually responsive for clients
const SNAPSHOT_MS = 1000 / SNAPSHOT_RATE;
const MAX_SNAKE_LENGTH = 400; // Cap snake length to prevent lag
const MAX_SNAKE_POINTS_PER_SNAPSHOT = 140;
const PRESERVED_SNAKE_HEAD_POINTS = 40;
const DRAGON_PHASE_START_SECONDS = 120;
const DRAGON_SPEED_BONUS = 55;
const DRAGON_COLLISION_RADIUS_BONUS = 8;
const SPEED_RAMP_DURATION_MS = 3 * 60 * 1000; // 3 minutes to reach max speed
const MAX_SNAKE_SPEED = 350; // Faster than player (300)
const POWERUP_RADIUS = 12;
const POWERUP_DURATION = 5000;
const SPEED_BOOST_MULTIPLIER = 1.6;
const SNAKE_SLOW_MULTIPLIER = 0.5;

interface PowerUp {
  id: string;
  x: number;
  y: number;
  type: 'speed' | 'invincible' | 'slow_snake';
}

interface Player {
  id: string;
  name: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  color: string;
  alive: boolean;
  score: number;
  joinedAt: number;
  diedAt: number | null;
  speedUntil: number;
  invincibleUntil: number;
}

interface Snake {
  body: { x: number; y: number }[];
  targetLength: number;
}

type SnakeForm = 'snake' | 'dragon';

const players = new Map<string, Player>();
let gameStatus: 'waiting' | 'countdown' | 'playing' = 'waiting';
let gameStartTime: number | null = null;
let countdownEndTime: number | null = null;
const admins = new Set<string>();

let powerUps: PowerUp[] = [];
let lastPowerUpSpawnTime = 0;
let snakeSlowUntil = 0;

function getCornerSpawn() {
  const margin = 50;
  const cornerSize = 200;
  const corners = [
    { x: margin, y: margin },
    { x: MAP_WIDTH - margin - cornerSize, y: margin },
    { x: margin, y: MAP_HEIGHT - margin - cornerSize },
    { x: MAP_WIDTH - margin - cornerSize, y: MAP_HEIGHT - margin - cornerSize }
  ];
  const corner = corners[Math.floor(Math.random() * corners.length)];
  return {
    x: corner.x + Math.random() * cornerSize,
    y: corner.y + Math.random() * cornerSize
  };
}

let snake: Snake = {
  body: [{ x: MAP_WIDTH / 2, y: MAP_HEIGHT / 2 }],
  targetLength: 50,
};

let lastEatTime = Date.now();
let lastGrowTime = Date.now();
let wanderAngle = Math.random() * Math.PI * 2;

function generateColor() {
  const hue = Math.floor(Math.random() * 360);
  return `hsl(${hue}, 80%, 60%)`;
}

function resetSnake() {
  snake = {
    body: [{ x: MAP_WIDTH / 2, y: MAP_HEIGHT / 2 }],
    targetLength: 50,
  };
  lastEatTime = Date.now();
  lastGrowTime = Date.now();
}

function getElapsedSeconds(now: number) {
  if (gameStatus !== 'playing' || !gameStartTime) {
    return 0;
  }

  return Math.floor((now - gameStartTime) / 1000);
}

function getSnakeForm(now: number): SnakeForm {
  return getElapsedSeconds(now) >= DRAGON_PHASE_START_SECONDS ? 'dragon' : 'snake';
}

function serializeSnakeBody(body: Snake['body']) {
  const toPoint = (segment: { x: number; y: number }) => ({
    x: Math.round(segment.x),
    y: Math.round(segment.y),
  });

  if (body.length <= MAX_SNAKE_POINTS_PER_SNAPSHOT) {
    return body.map(toPoint);
  }

  const visibleBody = body.slice(0, PRESERVED_SNAKE_HEAD_POINTS).map(toPoint);
  const tailLength = body.length - PRESERVED_SNAKE_HEAD_POINTS;
  const remainingSlots = Math.max(1, MAX_SNAKE_POINTS_PER_SNAPSHOT - visibleBody.length);
  const stride = Math.max(1, Math.ceil(tailLength / remainingSlots));

  for (let i = PRESERVED_SNAKE_HEAD_POINTS; i < body.length; i += stride) {
    visibleBody.push(toPoint(body[i]));
  }

  const tail = toPoint(body[body.length - 1]);
  const lastVisible = visibleBody[visibleBody.length - 1];
  if (!lastVisible || lastVisible.x !== tail.x || lastVisible.y !== tail.y) {
    visibleBody.push(tail);
  }

  return visibleBody;
}

function updateGame() {
  const now = Date.now();

  if (gameStatus === 'countdown') {
    if (countdownEndTime && now >= countdownEndTime) {
      gameStatus = 'playing';
      gameStartTime = now;
      for (const player of players.values()) {
        player.joinedAt = now;
      }
    }
  }

  if (gameStatus === 'playing') {
    if (now - lastPowerUpSpawnTime > 4000 && powerUps.length < 8) {
      const types: PowerUp['type'][] = ['speed', 'invincible', 'slow_snake'];
      powerUps.push({
        id: Math.random().toString(36).substr(2, 9),
        x: Math.random() * (MAP_WIDTH - 100) + 50,
        y: Math.random() * (MAP_HEIGHT - 100) + 50,
        type: types[Math.floor(Math.random() * types.length)]
      });
      lastPowerUpSpawnTime = now;
    }
  }

  // Update players
  for (const player of players.values()) {
    if (!player.alive) continue;

    // Check powerup collisions
    if (gameStatus === 'playing') {
      for (let i = powerUps.length - 1; i >= 0; i--) {
        const pu = powerUps[i];
        const dx = player.x - pu.x;
        const dy = player.y - pu.y;
        if (dx * dx + dy * dy < (PLAYER_RADIUS + POWERUP_RADIUS) ** 2) {
          if (pu.type === 'speed') player.speedUntil = now + POWERUP_DURATION;
          if (pu.type === 'invincible') player.invincibleUntil = now + POWERUP_DURATION;
          if (pu.type === 'slow_snake') snakeSlowUntil = now + POWERUP_DURATION;
          powerUps.splice(i, 1);
        }
      }
    }

    // Normalize velocity
    const mag = Math.sqrt(player.vx * player.vx + player.vy * player.vy);
    let dx = 0;
    let dy = 0;
    if (mag > 0) {
      const currentSpeed = now < player.speedUntil ? PLAYER_SPEED * SPEED_BOOST_MULTIPLIER : PLAYER_SPEED;
      dx = (player.vx / mag) * currentSpeed * (SIMULATION_TICK_MS / 1000);
      dy = (player.vy / mag) * currentSpeed * (SIMULATION_TICK_MS / 1000);
    }

    player.x += dx;
    player.y += dy;

    // Clamp to map
    player.x = Math.max(PLAYER_RADIUS, Math.min(MAP_WIDTH - PLAYER_RADIUS, player.x));
    player.y = Math.max(PLAYER_RADIUS, Math.min(MAP_HEIGHT - PLAYER_RADIUS, player.y));
    
    // Update score (survival time in seconds)
    if (gameStatus === 'playing') {
      player.score = Math.floor((now - player.joinedAt) / 1000);
    } else {
      player.score = 0;
    }
  }

  if (gameStatus === 'playing') {
    let currentSnakeSpeed = SNAKE_SPEED;
    const snakeForm = getSnakeForm(now);
    if (gameStartTime) {
      const elapsed = now - gameStartTime;
      const speedIncrease = (elapsed / SPEED_RAMP_DURATION_MS) * (MAX_SNAKE_SPEED - SNAKE_SPEED);
      currentSnakeSpeed = Math.min(SNAKE_SPEED + speedIncrease, MAX_SNAKE_SPEED);
    }
    if (snakeForm === 'dragon') {
      currentSnakeSpeed += DRAGON_SPEED_BONUS;
    }
    if (now < snakeSlowUntil) {
      currentSnakeSpeed *= SNAKE_SLOW_MULTIPLIER;
    }

    // Find closest alive player
    let closestPlayer: Player | null = null;
    let minDistanceSq = Infinity;
    const head = snake.body[0];

    for (const player of players.values()) {
      if (!player.alive) continue;
      const dx = player.x - head.x;
      const dy = player.y - head.y;
      const distSq = dx * dx + dy * dy;
      if (distSq < minDistanceSq) {
        minDistanceSq = distSq;
        closestPlayer = player;
      }
    }

    // Move snake
    let moveX = 0;
    let moveY = 0;

    if (closestPlayer) {
      const dx = closestPlayer.x - head.x;
      const dy = closestPlayer.y - head.y;
      const mag = Math.hypot(dx, dy);
      
      if (mag > 0) {
        moveX = (dx / mag) * currentSnakeSpeed * (SIMULATION_TICK_MS / 1000);
        moveY = (dy / mag) * currentSnakeSpeed * (SIMULATION_TICK_MS / 1000);
      }
    } else {
      // Wander
      wanderAngle += (Math.random() - 0.5) * 0.5;
      moveX = Math.cos(wanderAngle) * currentSnakeSpeed * (SIMULATION_TICK_MS / 1000);
      moveY = Math.sin(wanderAngle) * currentSnakeSpeed * (SIMULATION_TICK_MS / 1000);
    }

    let newHead = {
      x: head.x + moveX,
      y: head.y + moveY
    };

    // Bounce off walls if wandering
    if (newHead.x < SNAKE_RADIUS || newHead.x > MAP_WIDTH - SNAKE_RADIUS) {
      wanderAngle = Math.PI - wanderAngle;
      newHead.x = Math.max(SNAKE_RADIUS, Math.min(MAP_WIDTH - SNAKE_RADIUS, newHead.x));
    }
    if (newHead.y < SNAKE_RADIUS || newHead.y > MAP_HEIGHT - SNAKE_RADIUS) {
      wanderAngle = -wanderAngle;
      newHead.y = Math.max(SNAKE_RADIUS, Math.min(MAP_HEIGHT - SNAKE_RADIUS, newHead.y));
    }

    snake.body.unshift(newHead);
    
    // Check collision with players
    const activeSnakeRadius = SNAKE_RADIUS + (snakeForm === 'dragon' ? DRAGON_COLLISION_RADIUS_BONUS : 0);
    const collisionRadiusSq = (PLAYER_RADIUS + activeSnakeRadius) ** 2;
    for (const player of players.values()) {
      if (!player.alive) continue;
      if (now < player.invincibleUntil) continue;
      
      let hit = false;
      for (const segment of snake.body) {
        const dx = player.x - segment.x;
        const dy = player.y - segment.y;
        if (dx * dx + dy * dy < collisionRadiusSq) {
          hit = true;
          break;
        }
      }
      
      if (hit) {
        player.alive = false;
        player.diedAt = now;
        snake.targetLength = Math.min(snake.targetLength + 20, MAX_SNAKE_LENGTH);
        lastEatTime = now;
        lastGrowTime = now; // Reset grow timer when eating
      }
    }

    // Snake growth every 1 second if no eat
    if (now - lastGrowTime > 1000) {
      snake.targetLength = Math.min(snake.targetLength + 5, MAX_SNAKE_LENGTH);
      lastGrowTime = now;
    }

    // Trim snake body
    while (snake.body.length > snake.targetLength) {
      snake.body.pop();
    }
  }
}

function broadcastState(io: Server) {
  const now = Date.now();
  const snakeForm = getSnakeForm(now);
  const playersList = Array.from(players.values()).map((player) => ({
    id: player.id,
    name: player.name,
    x: Math.round(player.x),
    y: Math.round(player.y),
    color: player.color,
    alive: player.alive,
    score: player.score,
    speed: now < player.speedUntil,
    invincible: now < player.invincibleUntil,
  }));

  const leaderboard = [...playersList]
    .sort((left, right) => right.score - left.score)
    .slice(0, 10)
    .map((player) => ({ name: player.name, score: player.score, alive: player.alive }));

  const elapsedTime = getElapsedSeconds(now);

  let countdownLeft = 0;
  if (gameStatus === 'countdown' && countdownEndTime) {
    countdownLeft = Math.ceil((countdownEndTime - now) / 1000);
  }

  io.emit('state', {
    status: gameStatus,
    elapsedTime,
    countdownLeft,
    players: playersList,
    powerUps,
    snakeSlow: now < snakeSlowUntil,
    snake: {
      targetLength: snake.targetLength,
      form: snakeForm,
      body: serializeSnakeBody(snake.body),
    },
    leaderboard,
  });
}

async function startServer() {
  const app = express();
  const server = http.createServer(app);
  const io = new Server(server, {
    cors: { origin: '*' }
  });
  const PORT = Number(process.env.PORT) || 3000;

  // API routes
  app.get('/api/health', (req, res) => {
    res.json({ status: 'ok' });
  });

  io.on('connection', (socket) => {
    console.log('Player connected:', socket.id);

    socket.on('admin:login', (password: string) => {
      if (password === 'sema123') {
        admins.add(socket.id);
        socket.emit('admin:auth', true);
      } else {
        socket.emit('admin:auth', false);
      }
    });

    socket.on('admin:start', () => {
      if (admins.has(socket.id)) {
        gameStatus = 'countdown';
        countdownEndTime = Date.now() + 3000;
        resetSnake();
        powerUps = [];
        snakeSlowUntil = 0;
        lastPowerUpSpawnTime = Date.now();
        const now = Date.now();
        for (const player of players.values()) {
          player.alive = true;
          player.score = 0;
          player.joinedAt = now;
          player.speedUntil = 0;
          player.invincibleUntil = 0;
          const spawn = getCornerSpawn();
          player.x = spawn.x;
          player.y = spawn.y;
        }
      }
    });

    socket.on('admin:reset', () => {
      if (admins.has(socket.id)) {
        gameStatus = 'waiting';
        gameStartTime = null;
        countdownEndTime = null;
        resetSnake();
        powerUps = [];
        snakeSlowUntil = 0;
        for (const player of players.values()) {
          player.score = 0;
          player.alive = true;
          player.speedUntil = 0;
          player.invincibleUntil = 0;
        }
      }
    });

    socket.on('join', (name: string) => {
      const safeName = (name || '').toString().slice(0, 15) || 'Anonymous';
      const spawn = getCornerSpawn();
      players.set(socket.id, {
        id: socket.id,
        name: safeName,
        x: spawn.x,
        y: spawn.y,
        vx: 0,
        vy: 0,
        color: generateColor(),
        alive: true,
        score: 0,
        joinedAt: Date.now(),
        diedAt: null,
        speedUntil: 0,
        invincibleUntil: 0,
      });
    });

    socket.on('input', (input: { vx: number, vy: number }) => {
      if (!input) return;
      const player = players.get(socket.id);
      if (player && player.alive) {
        player.vx = Number(input.vx) || 0;
        player.vy = Number(input.vy) || 0;
      }
    });

    socket.on('disconnect', () => {
      players.delete(socket.id);
      admins.delete(socket.id);
      console.log('Player disconnected:', socket.id);
    });
  });

  // Run gameplay simulation at a higher rate than network snapshots.
  setInterval(() => {
    updateGame();
  }, SIMULATION_TICK_MS);

  setInterval(() => {
    broadcastState(io);
  }, SNAPSHOT_MS);

  // Vite middleware for development
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
