const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const crypto = require('crypto');
const { createClient } = require('redis');

const app = express();
const server = http.createServer(app);

const redisClient = createClient({ url: 'redis://penales-redis:6379' });
redisClient.on('error', (err) => console.error('[REDIS] Error:', err));

(async () => {
  try {
    await redisClient.connect();
    console.log('[REDIS] Conectado exitosamente a Redis');
  } catch (err) {
    console.error('[REDIS] Error al conectar Redis:', err);
  }
})();

const io = new Server(server, {
  cors: {
    origin: ["https://penales.hausetienda.com.ar", "http://penales.hausetienda.com.ar"],
    methods: ["GET", "POST"],
    credentials: true
  }
});

app.use(express.json());
app.use(express.static(path.join(__dirname)));

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

const partidasActivas = {};

io.on('connection', (socket) => {
  console.log(`[SOCKET] Conectado: ${socket.id}`);

  socket.on('obtener-ranking', async () => {
    try {
      const topPlayers = await redisClient.zRangeWithScores('ranking', 0, 4, { REV: true });
      socket.emit('actualizar-ranking', topPlayers);
    } catch (e) {
      console.error(e);
    }
  });

  socket.on('buscar-partida-rapida', async (data) => {
    try {
      const salaEspera = await redisClient.get('partida:publica:espera');

      if (salaEspera && salaEspera !== socket.id) {
        await redisClient.del('partida:publica:espera');
        const salaId = `SALA-PUB-${salaEspera}`;
        
        socket.join(salaId);
        
        const rivalDataRaw = await redisClient.get(`player:${salaEspera}`);
        const rivalData = rivalDataRaw ? JSON.parse(rivalDataRaw) : { nombre: 'Rival' };

        partidasActivas[salaId] = {
          jugadores: {
            [salaEspera]: { nombre: rivalData.nombre, goles: 0, tiros: 0 },
            [socket.id]: { nombre: data.nombre, goles: 0, tiros: 0 }
          },
          pateador: salaEspera,
          atajador: socket.id,
          ronda: 1
        };

        io.to(salaEspera).emit('partida-encontrada', { salaId, rival: data.nombre, rol: 'PATEADOR' });
        socket.emit('partida-encontrada', { salaId, rival: rivalData.nombre, rol: 'ARQUERO' });
      } else {
        await redisClient.set('partida:publica:espera', socket.id);
        await redisClient.set(`player:${socket.id}`, JSON.stringify({ nombre: data.nombre }));
        socket.join(`SALA-PUB-${socket.id}`);
        socket.emit('esperando-rival', { mensaje: 'Buscando un rival en la red...' });
      }
    } catch (err) {
      console.error(err);
    }
  });

  socket.on('crear-sala-privada', async (data) => {
    const codigo = crypto.randomBytes(3).toString('hex').toUpperCase();
    const salaId = `SALA-PRIV-${codigo}`;
    
    socket.join(salaId);
    await redisClient.set(`privada:${codigo}`, JSON.stringify({ creador: socket.id, creadorNombre: data.nombre, estado: 'esperando' }));
    
    socket.emit('sala-privada-creada', { codigo });
  });

  socket.on('unirse-sala-privada', async (data) => {
    const codigo = data.codigo.toUpperCase();
    const salaId = `SALA-PRIV-${codigo}`;
    const salaRaw = await redisClient.get(`privada:${codigo}`);

    if (!salaRaw) {
      socket.emit('error-sala', { mensaje: 'La sala no existe o venció.' });
      return;
    }

    const salaInfo = JSON.parse(salaRaw);
    socket.join(salaId);
    await redisClient.del(`privada:${codigo}`);

    partidasActivas[salaId] = {
      jugadores: {
        [salaInfo.creador]: { nombre: salaInfo.creadorNombre, goles: 0, tiros: 0 },
        [socket.id]: { nombre: data.nombre, goles: 0, tiros: 0 }
      },
      pateador: salaInfo.creador,
      atajador: socket.id,
      ronda: 1
    };

    io.to(salaInfo.creador).emit('partida-encontrada', { salaId, rival: data.nombre, rol: 'PATEADOR' });
    socket.emit('partida-encontrada', { salaId, rival: salaInfo.creadorNombre, rol: 'ARQUERO' });
  });

  socket.on('enviar-movimiento', async (data) => {
    const { salaId, mov } = data;
    const juego = partidasActivas[salaId];

    if (!juego) return;

    const jugador = juego.jugadores[socket.id];
    jugador.eleccion = mov;

    const j1Id = juego.pateador;
    const j2Id = juego.atajador;

    if (juego.jugadores[j1Id].eleccion && juego.jugadores[j2Id].eleccion) {
      const pEleccion = juego.jugadores[j1Id].eleccion;
      const aEleccion = juego.jugadores[j2Id].eleccion;

      let resultado = 'GOL';
      // Si el arquero adivinó exactamente el cuadrante, es atajada
      if (pEleccion === aEleccion) {
        resultado = 'ATAJADA';
      } else {
        juego.jugadores[j1Id].goles += 1;
      }

      juego.jugadores[j1Id].tiros += 1;

      io.to(salaId).emit('resultado-jugada', {
        resultado,
        pateadorEleccion: pEleccion,
        atajadorEleccion: aEleccion,
        score: {
          [j1Id]: juego.jugadores[j1Id].goles,
          [j2Id]: juego.jugadores[j2Id].goles
        }
      });

      juego.jugadores[j1Id].eleccion = null;
      juego.jugadores[j2Id].eleccion = null;

      // Definición básica a 3 tiros cada uno mínimo
      if (juego.jugadores[j1Id].tiros >= 3 && juego.jugadores[j2Id].tiros >= 3 && juego.pateador === j1Id) {
        if (juego.jugadores[j1Id].goles !== juego.jugadores[j2Id].goles) {
          await finalizarPartida(salaId, juego);
          return;
        }
      }

      // Cambiar roles
      juego.pateador = j2Id;
      juego.atajador = j1Id;

      setTimeout(() => {
        io.to(juego.pateador).emit('nuevo-turno', { rol: 'PATEADOR' });
        io.to(juego.atajador).emit('nuevo-turno', { rol: 'ARQUERO' });
      }, 4000);
    }
  });

  async function finalizarPartida(salaId, juego) {
    const ids = Object.keys(juego.jugadores);
    let ganadorId = ids[0];
    let perdedorId = ids[1];

    if (juego.jugadores[ids[1]].goles > juego.jugadores[ids[0]].goles) {
      ganadorId = ids[1];
      perdedorId = ids[0];
    }

    const ganadorNombre = juego.jugadores[ganadorId].nombre;
    const perdedorNombre = juego.jugadores[perdedorId].nombre;

    try {
      await redisClient.zIncrBy('ranking', 3, ganadorNombre);
      await redisClient.zIncrBy('ranking', 0, perdedorNombre);
    } catch (e) {
      console.error(e);
    }

    io.to(salaId).emit('partida-terminada', {
      ganador: ganadorNombre,
      scoreFinal: `${juego.jugadores[ganadorId].goles} a ${juego.jugadores[perdedorId].goles}`
    });

    delete partidasActivas[salaId];
  }

  socket.on('disconnect', async () => {
    const espera = await redisClient.get('partida:publica:espera');
    if (espera === socket.id) await redisClient.del('partida:publica:espera');
  });
});

const PORT = process.env.PORT || 3001;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`[BACKEND] Escuchando en puerto ${PORT}`);
});
