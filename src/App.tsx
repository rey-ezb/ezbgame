import React, { startTransition, useEffect, useRef, useState } from 'react';
import { io, Socket } from 'socket.io-client';

const MAP_WIDTH = 1200;
const MAP_HEIGHT = 1200;
const PLAYER_RADIUS = 15;
const SNAKE_RADIUS = 20;
const PLAYER_SPEED = 300;
const SPEED_BOOST_MULTIPLIER = 1.6;
const GRID_SIZE = 50;
const UI_STATE_INTERVAL_MS = 33;
const MAX_FRAME_TIME_MS = 50;
const PLAYER_SMOOTHING = 12;
const SNAKE_SMOOTHING = 14;
const RECONCILIATION_SNAP_DISTANCE = 140;
const RECONCILIATION_BLEND = 0.2;

type Vec2 = {
  x: number;
  y: number;
};

type PowerUp = {
  id: string;
  x: number;
  y: number;
  type: 'speed' | 'invincible' | 'slow_snake';
};

type PlayerState = {
  id: string;
  name: string;
  x: number;
  y: number;
  color: string;
  alive: boolean;
  score: number;
  speed?: boolean;
  invincible?: boolean;
};

type GameState = {
  status: 'waiting' | 'countdown' | 'playing';
  elapsedTime: number;
  countdownLeft: number;
  players: PlayerState[];
  powerUps: PowerUp[];
  snakeSlow: boolean;
  snake: {
    targetLength: number;
    form: 'snake' | 'dragon';
    body: Vec2[];
  };
  leaderboard: Array<{
    name: string;
    score: number;
    alive: boolean;
  }>;
};

const clampToArena = (position: Vec2): Vec2 => ({
  x: Math.max(PLAYER_RADIUS, Math.min(MAP_WIDTH - PLAYER_RADIUS, position.x)),
  y: Math.max(PLAYER_RADIUS, Math.min(MAP_HEIGHT - PLAYER_RADIUS, position.y)),
});

const createArenaCanvas = (): HTMLCanvasElement => {
  const arenaCanvas = document.createElement('canvas');
  arenaCanvas.width = MAP_WIDTH;
  arenaCanvas.height = MAP_HEIGHT;

  const arenaContext = arenaCanvas.getContext('2d');
  if (!arenaContext) {
    return arenaCanvas;
  }

  arenaContext.fillStyle = '#f0f0f0';
  arenaContext.fillRect(0, 0, MAP_WIDTH, MAP_HEIGHT);

  arenaContext.strokeStyle = '#e0e0e0';
  arenaContext.lineWidth = 1;
  for (let x = 0; x <= MAP_WIDTH; x += GRID_SIZE) {
    arenaContext.beginPath();
    arenaContext.moveTo(x, 0);
    arenaContext.lineTo(x, MAP_HEIGHT);
    arenaContext.stroke();
  }
  for (let y = 0; y <= MAP_HEIGHT; y += GRID_SIZE) {
    arenaContext.beginPath();
    arenaContext.moveTo(0, y);
    arenaContext.lineTo(MAP_WIDTH, y);
    arenaContext.stroke();
  }

  arenaContext.strokeStyle = '#333';
  arenaContext.lineWidth = 4;
  arenaContext.strokeRect(0, 0, MAP_WIDTH, MAP_HEIGHT);

  return arenaCanvas;
};

export default function App() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const canvasContextRef = useRef<CanvasRenderingContext2D | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const keysRef = useRef<{ [key: string]: boolean }>({});
  const [socket, setSocket] = useState<Socket | null>(null);
  const [gameState, setGameState] = useState<GameState | null>(null);
  const gameStateRef = useRef<GameState | null>(null);
  const socketRef = useRef<Socket | null>(null);
  const [joined, setJoined] = useState(false);
  const [name, setName] = useState('');
  const [dead, setDead] = useState(false);
  const [score, setScore] = useState(0);
  const [spectating, setSpectating] = useState(false);
  
  const [isAdmin, setIsAdmin] = useState(false);
  const [showAdminModal, setShowAdminModal] = useState(false);
  const [adminPass, setAdminPass] = useState('');
  const lastUiSyncRef = useRef(0);
  const lastRenderTimeRef = useRef<number | null>(null);
  const localInputRef = useRef<Vec2>({ x: 0, y: 0 });
  const predictedSelfRef = useRef<Vec2 | null>(null);
  const smoothedPlayersRef = useRef<Record<string, Vec2>>({});
  const smoothedSnakeRef = useRef<Vec2[]>([]);
  const arenaCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const lastSentInputRef = useRef<Vec2>({ x: 0, y: 0 });

  useEffect(() => {
    arenaCanvasRef.current = createArenaCanvas();
  }, []);

  const joinedRef = useRef(joined);
  const deadRef = useRef(dead);
  const adminPassRef = useRef(adminPass);
  const isAdminRef = useRef(isAdmin);
  const nameRef = useRef(name);
  
  useEffect(() => {
    joinedRef.current = joined;
  }, [joined]);

  useEffect(() => {
    deadRef.current = dead;
  }, [dead]);

  useEffect(() => {
    adminPassRef.current = adminPass;
  }, [adminPass]);

  useEffect(() => {
    isAdminRef.current = isAdmin;
  }, [isAdmin]);

  useEffect(() => {
    nameRef.current = name;
  }, [name]);

  useEffect(() => {
    socketRef.current = socket;
  }, [socket]);

  useEffect(() => {
    const newSocket = io({
      transports: ['websocket', 'polling'],
      rememberUpgrade: true,
    });
    setSocket(newSocket);
    socketRef.current = newSocket;

    newSocket.on('connect', () => {
      // Re-authenticate admin if we were logged in
      if (isAdminRef.current && adminPassRef.current) {
        newSocket.emit('admin:login', adminPassRef.current);
      }
      // Re-join game if we were playing
      if (joinedRef.current && !deadRef.current && nameRef.current) {
        newSocket.emit('join', nameRef.current);
      }
    });

    newSocket.on('state', (state: GameState) => {
      const previousState = gameStateRef.current;
      gameStateRef.current = state;

      // Check if we died or revived
      const me = state.players?.find((player) => player.id === newSocket.id);
      if (me) {
        const predictedSelf = predictedSelfRef.current;
        if (!predictedSelf || !me.alive) {
          predictedSelfRef.current = { x: me.x, y: me.y };
        } else {
          const errorX = me.x - predictedSelf.x;
          const errorY = me.y - predictedSelf.y;
          const errorDistance = Math.hypot(errorX, errorY);
          if (errorDistance >= RECONCILIATION_SNAP_DISTANCE) {
            predictedSelfRef.current = { x: me.x, y: me.y };
          } else {
            predictedSelfRef.current = {
              x: predictedSelf.x + errorX * RECONCILIATION_BLEND,
              y: predictedSelf.y + errorY * RECONCILIATION_BLEND,
            };
          }
        }
      } else if (!joinedRef.current || deadRef.current) {
        predictedSelfRef.current = null;
      }

      const nextPlayerIds = new Set<string>();
      for (const player of state.players ?? []) {
        nextPlayerIds.add(player.id);
        smoothedPlayersRef.current[player.id] ??= { x: player.x, y: player.y };
      }
      for (const playerId of Object.keys(smoothedPlayersRef.current)) {
        if (!nextPlayerIds.has(playerId)) {
          delete smoothedPlayersRef.current[playerId];
        }
      }

      if (state.snake?.body?.length > 0 && smoothedSnakeRef.current.length === 0) {
        smoothedSnakeRef.current = state.snake.body.map((segment) => ({ x: segment.x, y: segment.y }));
      }

      if (me) {
        if (!me.alive && !deadRef.current && joinedRef.current) {
          setDead(true);
          setJoined(false);
          setScore(me.score);
        } else if (me.alive && (!joinedRef.current || deadRef.current)) {
          setDead(false);
          setJoined(true);
          setSpectating(false);
        }
      }

      const now = performance.now();
      const shouldRefreshUi =
        !previousState ||
        now - lastUiSyncRef.current >= UI_STATE_INTERVAL_MS ||
        previousState?.status !== state?.status ||
        previousState?.countdownLeft !== state?.countdownLeft ||
        previousState?.elapsedTime !== state?.elapsedTime ||
        previousState?.snake?.form !== state?.snake?.form;

      if (shouldRefreshUi) {
        lastUiSyncRef.current = now;
        startTransition(() => {
          setGameState(state);
        });
      }
    });

    newSocket.on('admin:auth', (success: boolean) => {
      if (success) {
        setIsAdmin(true);
        setShowAdminModal(false);
      } else {
        alert('Incorrect password');
      }
    });

    return () => {
      socketRef.current = null;
      newSocket.close();
    };
  }, []);

  useEffect(() => {
    if (!socket || !joined || dead) return;

    const updateVelocity = () => {
      let vx = 0;
      let vy = 0;
      if (keysRef.current['ArrowUp'] || keysRef.current['w'] || keysRef.current['W']) vy -= 1;
      if (keysRef.current['ArrowDown'] || keysRef.current['s'] || keysRef.current['S']) vy += 1;
      if (keysRef.current['ArrowLeft'] || keysRef.current['a'] || keysRef.current['A']) vx -= 1;
      if (keysRef.current['ArrowRight'] || keysRef.current['d'] || keysRef.current['D']) vx += 1;

      localInputRef.current = { x: vx, y: vy };
      if (lastSentInputRef.current.x === vx && lastSentInputRef.current.y === vy) {
        return;
      }

      lastSentInputRef.current = { x: vx, y: vy };
      socket.emit('input', { vx, vy });
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      keysRef.current[e.key] = true;
      updateVelocity();
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      keysRef.current[e.key] = false;
      updateVelocity();
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      keysRef.current = {};
      localInputRef.current = { x: 0, y: 0 };
      lastSentInputRef.current = { x: 0, y: 0 };
      socket.emit('input', { vx: 0, vy: 0 });
    };
  }, [socket, joined, dead]);

  // Handle canvas resize with ResizeObserver
  useEffect(() => {
    if (!containerRef.current || !canvasRef.current) return;
    
    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (canvasRef.current) {
          canvasRef.current.width = entry.contentRect.width;
          canvasRef.current.height = entry.contentRect.height;
          canvasContextRef.current = canvasRef.current.getContext('2d', {
            alpha: false,
            desynchronized: true,
          });
        }
      }
    });
    
    resizeObserver.observe(containerRef.current);
    return () => resizeObserver.disconnect();
  }, []);

  // Render game loop
  useEffect(() => {
    let animationFrameId: number;

    const render = (frameTime: number) => {
      animationFrameId = requestAnimationFrame(render);

      if (!canvasRef.current) return;
      const ctx =
        canvasContextRef.current ??
        canvasRef.current.getContext('2d', {
          alpha: false,
          desynchronized: true,
        });
      if (!ctx) return;
      canvasContextRef.current = ctx;

      const state = gameStateRef.current;
      const currentSocket = socketRef.current;
      
      const width = canvasRef.current.width;
      const height = canvasRef.current.height;
      const previousFrameTime = lastRenderTimeRef.current ?? frameTime;
      const deltaTime = Math.min(MAX_FRAME_TIME_MS, frameTime - previousFrameTime);
      const dt = deltaTime / 1000;
      lastRenderTimeRef.current = frameTime;

      // Clear background
      ctx.fillStyle = '#f0f0f0';
      ctx.fillRect(0, 0, width, height);

      const renderedPlayers = currentSocket && state
        ? (state.players ?? []).map((player) => {
        if (player.id === currentSocket.id && player.alive) {
          const predictedSelf = predictedSelfRef.current ?? { x: player.x, y: player.y };
          predictedSelfRef.current = predictedSelf;

          const input = localInputRef.current;
          const inputMagnitude = Math.hypot(input.x, input.y);
          if (inputMagnitude > 0) {
            const movementSpeed = (player.speed ? SPEED_BOOST_MULTIPLIER : 1) * PLAYER_SPEED;
            const normalizedX = input.x / inputMagnitude;
            const normalizedY = input.y / inputMagnitude;
            const nextPosition = clampToArena({
              x: predictedSelf.x + normalizedX * movementSpeed * dt,
              y: predictedSelf.y + normalizedY * movementSpeed * dt,
            });
            predictedSelf.x = nextPosition.x;
            predictedSelf.y = nextPosition.y;
          }

          return {
            ...player,
            x: predictedSelf.x,
            y: predictedSelf.y,
          };
        }

        const smoothedPosition = smoothedPlayersRef.current[player.id] ?? { x: player.x, y: player.y };
        const followAmount = Math.min(1, dt * PLAYER_SMOOTHING);
        smoothedPosition.x += (player.x - smoothedPosition.x) * followAmount;
        smoothedPosition.y += (player.y - smoothedPosition.y) * followAmount;
        smoothedPlayersRef.current[player.id] = smoothedPosition;

        return {
          ...player,
          x: smoothedPosition.x,
          y: smoothedPosition.y,
        };
      })
        : [];

      const snakeTargetBody = state?.snake?.body ?? [];
      if (snakeTargetBody.length === 0) {
        smoothedSnakeRef.current = [];
      } else {
        const followAmount = Math.min(1, dt * SNAKE_SMOOTHING);
        smoothedSnakeRef.current = snakeTargetBody.map((segment, index) => {
          const currentSegment = smoothedSnakeRef.current[index] ?? segment;
          return {
            x: currentSegment.x + (segment.x - currentSegment.x) * followAmount,
            y: currentSegment.y + (segment.y - currentSegment.y) * followAmount,
          };
        });
      }
      const renderedSnakeBody = smoothedSnakeRef.current;
      const isDragon = state?.snake?.form === 'dragon';

      // Find our player to center camera
      const me = currentSocket ? renderedPlayers.find((player) => player.id === currentSocket.id) : undefined;
      let camX = MAP_WIDTH / 2;
      let camY = MAP_HEIGHT / 2;
      
      if (me && me.alive) {
        camX = me.x;
        camY = me.y;
      } else if (renderedSnakeBody[0]) {
        // Spectator camera follows the snake head
        camX = renderedSnakeBody[0].x || 0;
        camY = renderedSnakeBody[0].y || 0;
      }
      
      // Calculate viewport bounds for culling
      const viewLeft = camX - width / 2 - 100;
      const viewRight = camX + width / 2 + 100;
      const viewTop = camY - height / 2 - 100;
      const viewBottom = camY + height / 2 + 100;
      
      ctx.save();
      // Translate to center camera on player
      ctx.translate(width / 2 - camX, height / 2 - camY);

      if (arenaCanvasRef.current) {
        ctx.drawImage(arenaCanvasRef.current, 0, 0);
      }

      // Draw powerups
      if (state?.powerUps) {
        for (const pu of state.powerUps) {
          if (pu.x < viewLeft || pu.x > viewRight || pu.y < viewTop || pu.y > viewBottom) continue;
          
          ctx.beginPath();
          ctx.arc(pu.x, pu.y, 12, 0, Math.PI * 2);
          
          if (pu.type === 'speed') ctx.fillStyle = '#fbbf24'; // amber-400
          else if (pu.type === 'invincible') ctx.fillStyle = '#22d3ee'; // cyan-400
          else if (pu.type === 'slow_snake') ctx.fillStyle = '#c084fc'; // purple-400
          
          ctx.fill();
          ctx.strokeStyle = '#fff';
          ctx.lineWidth = 2;
          ctx.stroke();

          ctx.fillStyle = '#000';
          ctx.font = 'bold 12px sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(pu.type === 'speed' ? '⚡' : pu.type === 'invincible' ? '🛡️' : '🐌', pu.x, pu.y + 1);
        }
      }

      // Draw snake
      if (renderedSnakeBody.length > 0) {
        const isSlowed = state.snakeSlow;
        for (let i = renderedSnakeBody.length - 1; i >= 0; i--) {
          const segment = renderedSnakeBody[i];
          
          // Viewport culling - skip rendering if segment is off-screen
          if (segment.x < viewLeft || segment.x > viewRight || segment.y < viewTop || segment.y > viewBottom) {
            continue;
          }

          ctx.fillStyle = isDragon
            ? (i === 0 ? '#ea580c' : '#f97316')
            : isSlowed
              ? (i === 0 ? '#9333ea' : '#a855f7')
              : (i === 0 ? '#16a34a' : '#22c55e');
          ctx.beginPath();
          const radius = Math.max(1, (isDragon ? SNAKE_RADIUS + 8 : SNAKE_RADIUS) - (i * 0.05));
          ctx.arc(segment.x, segment.y, radius, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = isDragon ? '#9a3412' : isSlowed ? '#7e22ce' : '#15803d';
          ctx.lineWidth = 2;
          ctx.stroke();
          
          // Draw the snake or dragon head.
          if (i === 0) {
            let angle = 0;
            if (renderedSnakeBody.length > 1) {
              const dx = segment.x - renderedSnakeBody[1].x;
              const dy = segment.y - renderedSnakeBody[1].y;
              angle = Math.atan2(dy, dx);
            }

            ctx.save();
            ctx.translate(segment.x, segment.y);
            ctx.rotate(angle);

            if (isDragon) {
              ctx.fillStyle = '#facc15';
              ctx.beginPath();
              ctx.moveTo(-radius * 0.2, -radius * 1.4);
              ctx.lineTo(radius * 0.35, -radius * 0.55);
              ctx.lineTo(-radius * 0.45, -radius * 0.55);
              ctx.closePath();
              ctx.fill();

              ctx.beginPath();
              ctx.moveTo(-radius * 0.2, radius * 1.4);
              ctx.lineTo(radius * 0.35, radius * 0.55);
              ctx.lineTo(-radius * 0.45, radius * 0.55);
              ctx.closePath();
              ctx.fill();

              ctx.fillStyle = '#111827';
              ctx.beginPath(); ctx.arc(radius * 0.3, -radius * 0.4, 4, 0, Math.PI * 2); ctx.fill();
              ctx.beginPath(); ctx.arc(radius * 0.3, radius * 0.4, 4, 0, Math.PI * 2); ctx.fill();

              ctx.strokeStyle = '#7f1d1d';
              ctx.lineWidth = 4;
              ctx.beginPath();
              ctx.moveTo(radius * 0.15, -radius * 0.45);
              ctx.lineTo(radius * 0.95, -radius * 0.95);
              ctx.moveTo(radius * 0.15, radius * 0.45);
              ctx.lineTo(radius * 0.95, radius * 0.95);
              ctx.stroke();

              ctx.fillStyle = '#fde68a';
              ctx.beginPath();
              ctx.moveTo(radius * 0.95, 0);
              ctx.lineTo(radius * 1.45, -radius * 0.28);
              ctx.lineTo(radius * 1.45, radius * 0.28);
              ctx.closePath();
              ctx.fill();
            } else {
              ctx.fillStyle = 'white';
              ctx.beginPath(); ctx.arc(4, -8, 6, 0, Math.PI * 2); ctx.fill();
              ctx.beginPath(); ctx.arc(4, 8, 6, 0, Math.PI * 2); ctx.fill();
              
              ctx.fillStyle = 'black';
              ctx.beginPath(); ctx.arc(6, -8, 3, 0, Math.PI * 2); ctx.fill();
              ctx.beginPath(); ctx.arc(6, 8, 3, 0, Math.PI * 2); ctx.fill();

              ctx.beginPath();
              ctx.arc(2, 0, 12, -Math.PI / 2.5, Math.PI / 2.5);
              ctx.strokeStyle = 'black';
              ctx.lineWidth = 3;
              ctx.stroke();
            }

            ctx.restore();
          }
        }
      }

      // Draw players
      if (renderedPlayers.length > 0) {
        for (const player of renderedPlayers) {
          if (!player || !player.alive) continue;
          
          // Draw auras
          if (player.invincible) {
            ctx.beginPath();
            ctx.arc(player.x || 0, player.y || 0, PLAYER_RADIUS + 6, 0, Math.PI * 2);
            ctx.fillStyle = 'rgba(34, 211, 238, 0.4)';
            ctx.fill();
            ctx.strokeStyle = '#22d3ee';
            ctx.lineWidth = 2;
            ctx.stroke();
          } else if (player.speed) {
            ctx.beginPath();
            ctx.arc(player.x || 0, player.y || 0, PLAYER_RADIUS + 4, 0, Math.PI * 2);
            ctx.strokeStyle = '#fbbf24';
            ctx.lineWidth = 3;
            ctx.setLineDash([5, 5]);
            ctx.stroke();
            ctx.setLineDash([]);
          }

          ctx.fillStyle = player.color || '#000';
          ctx.beginPath();
          ctx.arc(player.x || 0, player.y || 0, PLAYER_RADIUS, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = '#000';
          ctx.lineWidth = 2;
          ctx.stroke();

          // Draw name
          ctx.fillStyle = '#000';
          ctx.font = 'bold 14px sans-serif';
          ctx.textAlign = 'center';
          ctx.fillText(player.name || '', player.x || 0, (player.y || 0) - 25);
        }
      }

      ctx.restore();
    };

    animationFrameId = requestAnimationFrame(render);

    return () => {
      cancelAnimationFrame(animationFrameId);
      lastRenderTimeRef.current = null;
    };
  }, []);

  const handleJoin = (e: React.FormEvent) => {
    e.preventDefault();
    if (name.trim() && socket) {
      predictedSelfRef.current = null;
      socket.emit('join', name);
      setJoined(true);
      setDead(false);
    }
  };

  return (
    <div ref={containerRef} className="relative w-full h-screen overflow-hidden bg-gray-100">
      <canvas ref={canvasRef} className="block w-full h-full" />
      
      {/* UI Overlay */}
      <div className="absolute top-0 left-0 w-full h-full pointer-events-none">
        
        {/* Admin Login Button */}
        <button 
          onClick={() => setShowAdminModal(true)} 
          className="absolute top-4 left-4 text-xs font-bold text-gray-400 hover:text-gray-800 pointer-events-auto transition-colors bg-white/50 px-2 py-1 rounded"
        >
          Admin
        </button>

        {/* Admin Modal */}
        {showAdminModal && !isAdmin && (
          <div className="absolute inset-0 flex items-center justify-center bg-black/50 backdrop-blur-sm pointer-events-auto z-50">
            <div className="bg-white p-6 rounded-xl shadow-2xl max-w-sm w-full">
              <h2 className="text-xl font-bold mb-4 text-gray-900">Admin Login</h2>
              <input 
                type="password" 
                placeholder="Password"
                value={adminPass} 
                onChange={e => setAdminPass(e.target.value)} 
                className="border border-gray-300 p-3 mb-4 w-full rounded-lg focus:ring-2 focus:ring-blue-500 outline-none" 
              />
              <div className="flex gap-2">
                <button 
                  onClick={() => socket?.emit('admin:login', adminPass)} 
                  className="bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded-lg font-bold w-full transition-colors"
                >
                  Login
                </button>
                <button 
                  onClick={() => setShowAdminModal(false)} 
                  className="bg-gray-200 hover:bg-gray-300 text-gray-800 px-4 py-2 rounded-lg font-bold w-full transition-colors"
                >
                  Cancel
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Admin Controls */}
        {isAdmin && (
          <div className="absolute bottom-4 left-4 bg-white/90 backdrop-blur p-4 rounded-xl shadow-lg pointer-events-auto border border-gray-200 z-50">
            <h3 className="font-bold mb-3 text-gray-800 border-b pb-1">Admin Controls</h3>
            <div className="flex flex-col gap-2">
              <button 
                onClick={() => socket?.emit('admin:start')} 
                className="bg-green-500 hover:bg-green-600 text-white px-4 py-2 rounded-lg font-bold transition-colors"
              >
                Start Game
              </button>
              <button 
                onClick={() => socket?.emit('admin:reset')} 
                className="bg-red-500 hover:bg-red-600 text-white px-4 py-2 rounded-lg font-bold transition-colors"
              >
                Reset to Lobby
              </button>
            </div>
          </div>
        )}

        {/* Waiting Overlay */}
        {gameState?.status === 'waiting' && joined && !dead && (
          <div className="absolute top-20 left-1/2 transform -translate-x-1/2 bg-yellow-400 text-yellow-900 px-8 py-3 rounded-full font-bold shadow-lg pointer-events-auto animate-pulse text-lg border-2 border-yellow-500">
            Waiting for admin to start the game...
          </div>
        )}

        {/* Countdown Overlay */}
        {gameState?.status === 'countdown' && joined && !dead && (
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none z-50">
            <div className="text-[15rem] font-black text-white drop-shadow-[0_0_40px_rgba(255,0,0,0.8)] animate-pulse">
              {gameState.countdownLeft > 0 ? gameState.countdownLeft : 'GO!'}
            </div>
          </div>
        )}
        
        {/* Timer */}
        {gameState && gameState.status === 'playing' && (
          <div className="absolute top-4 left-1/2 transform -translate-x-1/2 bg-white/90 backdrop-blur px-6 py-2 rounded-full shadow-lg border border-gray-200 pointer-events-auto font-mono text-3xl font-black text-gray-800 z-40 flex flex-col items-center">
            <div>{Math.floor((gameState.elapsedTime || 0) / 60).toString().padStart(2, '0')}:{((gameState.elapsedTime || 0) % 60).toString().padStart(2, '0')}</div>
            <div className="text-xs text-red-500 font-bold uppercase tracking-widest mt-1">
              {gameState.snake?.form === 'dragon' ? 'Dragon phase' : 'Survival Time'}
            </div>
          </div>
        )}
        
        {/* Leaderboard */}
        {gameState && gameState.leaderboard && (
          <div className="absolute top-4 right-4 bg-white/80 backdrop-blur p-4 rounded-xl shadow-lg border border-gray-200 pointer-events-auto min-w-[200px]">
            <h2 className="text-lg font-bold mb-2 text-gray-800 border-b pb-1">Leaderboard</h2>
            <ul className="space-y-1">
              {gameState.leaderboard.map((p: any, i: number) => (
                <li key={i} className="flex justify-between text-sm">
                  <span className={`font-medium ${!p?.alive ? 'line-through text-gray-400' : 'text-gray-700'}`}>
                    {i + 1}. {p?.name || 'Unknown'}
                  </span>
                  <span className="text-gray-600 font-mono">{p?.score || 0}s</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Join Screen */}
        {!joined && !dead && !spectating && (
          <div className="absolute inset-0 flex items-center justify-center bg-black/15 pointer-events-auto">
            <div className="bg-white p-8 rounded-2xl shadow-2xl max-w-md w-full text-center">
              <h1 className="text-4xl font-black text-gray-900 mb-2 tracking-tight">SNAKE SURVIVAL</h1>
              <p className="text-gray-600 mb-4">Use Arrow Keys or WASD to move.<br/>Survive 2 minutes and the snake transforms into a dragon.</p>
              
              <div className="bg-gray-50 rounded-xl p-4 mb-6 text-left text-sm border border-gray-200">
                <p className="font-bold text-gray-800 mb-2">Power-ups:</p>
                <ul className="space-y-2">
                  <li className="flex items-center gap-2"><span className="w-6 h-6 rounded-full bg-amber-400 flex items-center justify-center text-white font-bold">⚡</span> <span className="text-gray-600"><strong>Speed Boost:</strong> Move faster for 5s</span></li>
                  <li className="flex items-center gap-2"><span className="w-6 h-6 rounded-full bg-cyan-400 flex items-center justify-center text-white font-bold">🛡️</span> <span className="text-gray-600"><strong>Invincibility:</strong> Immune to snake for 5s</span></li>
                  <li className="flex items-center gap-2"><span className="w-6 h-6 rounded-full bg-purple-400 flex items-center justify-center text-white font-bold">🐌</span> <span className="text-gray-600"><strong>Slow Snake:</strong> Slows snake for everyone for 5s</span></li>
                </ul>
              </div>

              <form onSubmit={handleJoin} className="space-y-4">
                <input
                  type="text"
                  placeholder="Enter your name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  maxLength={15}
                  className="w-full px-4 py-3 rounded-lg border border-gray-300 focus:ring-2 focus:ring-red-500 focus:border-red-500 outline-none transition-all text-lg"
                  required
                />
                <div className="flex gap-4">
                  <button
                    type="submit"
                    className="w-full bg-red-600 hover:bg-red-700 text-white font-bold py-3 px-4 rounded-lg transition-colors text-lg"
                  >
                    Join Game
                  </button>
                  <button
                    type="button"
                    onClick={() => setSpectating(true)}
                    className="w-full bg-gray-200 hover:bg-gray-300 text-gray-900 font-bold py-3 px-4 rounded-lg transition-colors text-lg"
                  >
                    Spectate
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {/* Death Screen */}
        {dead && !spectating && (
          <div className="absolute inset-0 flex items-center justify-center bg-red-900/80 backdrop-blur-md pointer-events-auto">
            <div className="bg-white p-8 rounded-2xl shadow-2xl max-w-md w-full text-center">
              <h1 className="text-5xl font-black text-red-600 mb-2 tracking-tight">YOU DIED</h1>
              <p className="text-gray-600 mb-6 text-lg">The snake got you.</p>
              
              <div className="bg-gray-100 rounded-xl p-4 mb-6">
                <p className="text-sm text-gray-500 uppercase tracking-wider font-bold">Survival Time</p>
                <p className="text-4xl font-mono font-black text-gray-900">{score}s</p>
              </div>
              
              <div className="flex gap-4">
                <button
                  onClick={() => { setDead(false); setSpectating(false); }}
                  className="w-full bg-gray-900 hover:bg-black text-white font-bold py-3 px-4 rounded-lg transition-colors text-lg"
                >
                  Play Again
                </button>
                <button
                  onClick={() => setSpectating(true)}
                  className="w-full bg-gray-200 hover:bg-gray-300 text-gray-900 font-bold py-3 px-4 rounded-lg transition-colors text-lg"
                >
                  Spectate
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Spectator UI */}
        {spectating && (
          <div className="absolute bottom-8 left-1/2 transform -translate-x-1/2 bg-black/80 text-white px-6 py-3 rounded-full flex items-center gap-6 pointer-events-auto backdrop-blur-md shadow-2xl border border-white/10">
            <div className="flex items-center gap-2">
              <div className="w-2 h-2 bg-red-500 rounded-full animate-pulse"></div>
              <span className="font-bold tracking-widest text-sm text-gray-300">SPECTATING</span>
            </div>
            <button
              onClick={() => { setSpectating(false); setDead(false); }}
              className="bg-white text-black px-5 py-2 rounded-full font-bold text-sm hover:bg-gray-200 transition-colors"
            >
              Join Game
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
