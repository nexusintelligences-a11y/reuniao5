import type { Express, Request, Response } from "express";
import { createServer, type Server } from "http";
import { db } from "./db";
import { users, tenants, usuariosTenant, reunioes, transcricoes, meetingTypes, meetingBookings, meetingTenantMapping, meetingConfirmationPages } from "@shared/schema";
import { eq, and, gte, lte, desc } from "drizzle-orm";

// ==================== HELPER UTILITIES ====================

function generateSlug(title: string): string {
  return title
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .substring(0, 60);
}

interface TimeSlot {
  start: string;
  end: string;
}

interface AvailabilityConfig {
  weekdays: number[];
  timeSlots: TimeSlot[];
  timezone: string;
  exceptions?: { date: string; available: boolean; slots?: TimeSlot[] }[];
}

function calculateAvailableSlots(
  availabilityConfig: AvailabilityConfig,
  date: Date,
  duration: number,
  existingBookings: { scheduledTime: string; duration: number }[],
  bufferBefore: number = 0,
  bufferAfter: number = 0
): string[] {
  const dayOfWeek = date.getDay();
  const dateStr = date.toISOString().split('T')[0];
  
  const exception = availabilityConfig.exceptions?.find(e => e.date === dateStr);
  if (exception && !exception.available) return [];
  
  if (!availabilityConfig.weekdays.includes(dayOfWeek)) return [];
  
  const timeSlots = exception?.slots || availabilityConfig.timeSlots;
  const slots: string[] = [];
  
  for (const slot of timeSlots) {
    const [startHour, startMin] = slot.start.split(':').map(Number);
    const [endHour, endMin] = slot.end.split(':').map(Number);
    
    let current = startHour * 60 + startMin;
    const end = endHour * 60 + endMin;
    
    while (current + duration <= end) {
      const hours = Math.floor(current / 60);
      const mins = current % 60;
      const timeStr = `${hours.toString().padStart(2, '0')}:${mins.toString().padStart(2, '0')}`;
      
      const slotStart = current - bufferBefore;
      const slotEnd = current + duration + bufferAfter;
      
      const hasConflict = existingBookings.some(booking => {
        const [bh, bm] = booking.scheduledTime.split(':').map(Number);
        const bookingStart = bh * 60 + bm;
        const bookingEnd = bookingStart + booking.duration;
        return (slotStart < bookingEnd && slotEnd > bookingStart);
      });
      
      if (!hasConflict) {
        slots.push(timeStr);
      }
      
      current += 15;
    }
  }
  
  return slots;
}

function generateCalendarLinks(
  title: string,
  description: string,
  startDateTime: Date,
  duration: number,
  location?: string
): { google: string; outlook: string; ics: string } {
  const endDateTime = new Date(startDateTime.getTime() + duration * 60000);
  
  const formatGoogleDate = (d: Date) => d.toISOString().replace(/-|:|\.\d+/g, '').slice(0, 15) + 'Z';
  const formatOutlookDate = (d: Date) => d.toISOString();
  
  const google = `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${encodeURIComponent(title)}&dates=${formatGoogleDate(startDateTime)}/${formatGoogleDate(endDateTime)}&details=${encodeURIComponent(description || '')}&location=${encodeURIComponent(location || '')}`;
  
  const outlook = `https://outlook.live.com/calendar/0/deeplink/compose?subject=${encodeURIComponent(title)}&startdt=${formatOutlookDate(startDateTime)}&enddt=${formatOutlookDate(endDateTime)}&body=${encodeURIComponent(description || '')}&location=${encodeURIComponent(location || '')}`;
  
  const icsContent = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//MeetFlow//Meeting Booking//PT',
    'BEGIN:VEVENT',
    `DTSTART:${formatGoogleDate(startDateTime)}`,
    `DTEND:${formatGoogleDate(endDateTime)}`,
    `SUMMARY:${title}`,
    `DESCRIPTION:${description || ''}`,
    `LOCATION:${location || ''}`,
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\n');
  
  const ics = `data:text/calendar;charset=utf-8,${encodeURIComponent(icsContent)}`;
  
  return { google, outlook, ics };
}
import bcrypt from "bcryptjs";
import { requireAuth, generateToken, autoAuth } from "./middlewares/auth";
import { requireTenant } from "./middlewares/tenant";
import { criarSala, gerarTokenParticipante, desativarSala } from "./services/hms100ms";
import { notificarReuniaoAgendada, notificarReuniaoIniciada, notificarReuniaoFinalizada, notificarBookingCriado, notificarBookingCancelado, notificarBookingConfirmado } from "./services/n8n";
import { initializeDefaultTenantAndUser } from "./services/init";

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {

  // Initialize default tenant and user on startup
  await initializeDefaultTenantAndUser();

  // ==================== AUTO LOGIN (No auth required) ====================

  // GET /api/auth/auto-login - Auto login with default user
  app.get("/api/auth/auto-login", async (req: Request, res: Response) => {
    try {
      const [user] = await db
        .select()
        .from(users)
        .where(eq(users.username, 'admin@meetflow.local'))
        .limit(1);

      if (!user) {
        return res.status(404).json({ message: "Usuário padrão não encontrado" });
      }

      const [usuarioTenant] = await db
        .select()
        .from(usuariosTenant)
        .where(eq(usuariosTenant.userId, user.id))
        .limit(1);

      let tenant = null;
      if (usuarioTenant) {
        const [tenantData] = await db
          .select()
          .from(tenants)
          .where(eq(tenants.id, usuarioTenant.tenantId))
          .limit(1);
        tenant = tenantData;
      }

      const token = generateToken({
        id: user.id,
        username: user.username,
        tenantId: usuarioTenant?.tenantId,
        usuarioTenantId: usuarioTenant?.id,
        role: usuarioTenant?.role || 'admin',
      });

      if (req.session) {
        (req.session as any).token = token;
      }

      return res.json({
        token,
        user: {
          id: user.id,
          username: user.username,
          nome: usuarioTenant?.nome || 'Administrador',
          email: usuarioTenant?.email,
          role: usuarioTenant?.role,
        },
        tenant: tenant ? {
          id: tenant.id,
          nome: tenant.nome,
          slug: tenant.slug,
        } : null,
      });
    } catch (error) {
      console.error("[Auth] Auto login error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // ==================== AUTH ROUTES ====================

  // POST /api/auth/login
  app.post("/api/auth/login", async (req: Request, res: Response) => {
    try {
      const { email, password } = req.body;

      if (!email || !password) {
        return res.status(400).json({ message: "Email e senha são obrigatórios" });
      }

      // Find user by username (email)
      const [user] = await db
        .select()
        .from(users)
        .where(eq(users.username, email))
        .limit(1);

      if (!user) {
        return res.status(401).json({ message: "Credenciais inválidas" });
      }

      // Verify password
      const validPassword = await bcrypt.compare(password, user.password);
      if (!validPassword) {
        return res.status(401).json({ message: "Credenciais inválidas" });
      }

      // Find user's tenant association
      const [usuarioTenant] = await db
        .select()
        .from(usuariosTenant)
        .where(eq(usuariosTenant.userId, user.id))
        .limit(1);

      let tenant = null;
      if (usuarioTenant) {
        const [tenantData] = await db
          .select()
          .from(tenants)
          .where(eq(tenants.id, usuarioTenant.tenantId))
          .limit(1);
        tenant = tenantData;
      }

      // Generate token
      const token = generateToken({
        id: user.id,
        username: user.username,
        tenantId: usuarioTenant?.tenantId,
        usuarioTenantId: usuarioTenant?.id,
        role: usuarioTenant?.role || 'user',
      });

      // Store token in session
      if (req.session) {
        (req.session as any).token = token;
      }

      return res.json({
        token,
        user: {
          id: user.id,
          username: user.username,
          nome: usuarioTenant?.nome,
          email: usuarioTenant?.email,
          role: usuarioTenant?.role,
        },
        tenant: tenant ? {
          id: tenant.id,
          nome: tenant.nome,
          slug: tenant.slug,
        } : null,
      });
    } catch (error) {
      console.error("[Auth] Login error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // POST /api/auth/register
  app.post("/api/auth/register", async (req: Request, res: Response) => {
    try {
      const { nome, email, password, nomeEmpresa, slug } = req.body;

      if (!nome || !email || !password || !nomeEmpresa || !slug) {
        return res.status(400).json({ message: "Todos os campos são obrigatórios" });
      }

      // Check if user already exists
      const [existingUser] = await db
        .select()
        .from(users)
        .where(eq(users.username, email))
        .limit(1);

      if (existingUser) {
        return res.status(409).json({ message: "Email já cadastrado" });
      }

      // Check if slug already exists
      const [existingTenant] = await db
        .select()
        .from(tenants)
        .where(eq(tenants.slug, slug))
        .limit(1);

      if (existingTenant) {
        return res.status(409).json({ message: "Slug já está em uso" });
      }

      // Hash password
      const hashedPassword = await bcrypt.hash(password, 10);

      // Create user
      const [newUser] = await db
        .insert(users)
        .values({
          username: email,
          password: hashedPassword,
        })
        .returning();

      // Create tenant
      const [newTenant] = await db
        .insert(tenants)
        .values({
          nome: nomeEmpresa,
          slug,
          email,
        })
        .returning();

      // Create usuario_tenant association (admin)
      const [newUsuarioTenant] = await db
        .insert(usuariosTenant)
        .values({
          tenantId: newTenant.id,
          userId: newUser.id,
          nome,
          email,
          role: 'admin',
        })
        .returning();

      // Generate token
      const token = generateToken({
        id: newUser.id,
        username: newUser.username,
        tenantId: newTenant.id,
        usuarioTenantId: newUsuarioTenant.id,
        role: 'admin',
      });

      return res.status(201).json({
        token,
        user: {
          id: newUser.id,
          username: newUser.username,
          nome,
          email,
          role: 'admin',
        },
        tenant: {
          id: newTenant.id,
          nome: newTenant.nome,
          slug: newTenant.slug,
        },
      });
    } catch (error) {
      console.error("[Auth] Register error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // POST /api/auth/logout
  app.post("/api/auth/logout", (req: Request, res: Response) => {
    if (req.session) {
      req.session.destroy((err) => {
        if (err) {
          return res.status(500).json({ message: "Erro ao fazer logout" });
        }
        res.clearCookie('connect.sid');
        return res.json({ message: "Logout realizado com sucesso" });
      });
    } else {
      return res.json({ message: "Logout realizado com sucesso" });
    }
  });

  // GET /api/auth/me
  app.get("/api/auth/me", requireAuth, async (req: Request, res: Response) => {
    try {
      const [user] = await db
        .select()
        .from(users)
        .where(eq(users.id, req.user!.id))
        .limit(1);

      if (!user) {
        return res.status(404).json({ message: "Usuário não encontrado" });
      }

      let usuarioTenant = null;
      let tenant = null;

      if (req.user!.usuarioTenantId) {
        const [ut] = await db
          .select()
          .from(usuariosTenant)
          .where(eq(usuariosTenant.id, req.user!.usuarioTenantId))
          .limit(1);
        usuarioTenant = ut;

        if (usuarioTenant) {
          const [t] = await db
            .select()
            .from(tenants)
            .where(eq(tenants.id, usuarioTenant.tenantId))
            .limit(1);
          tenant = t;
        }
      }

      return res.json({
        user: {
          id: user.id,
          username: user.username,
          nome: usuarioTenant?.nome,
          email: usuarioTenant?.email,
          role: usuarioTenant?.role,
        },
        tenant: tenant ? {
          id: tenant.id,
          nome: tenant.nome,
          slug: tenant.slug,
        } : null,
      });
    } catch (error) {
      console.error("[Auth] Get me error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // ==================== TENANT ROUTES ====================

  // GET /api/tenants/me
  app.get("/api/tenants/me", requireAuth, requireTenant, async (req: Request, res: Response) => {
    try {
      return res.json(req.tenant);
    } catch (error) {
      console.error("[Tenant] Get tenant error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // PATCH /api/tenants/me
  app.patch("/api/tenants/me", requireAuth, requireTenant, async (req: Request, res: Response) => {
    try {
      const { configuracoes, token100ms, appAccessKey, appSecret, nome, email, telefone, logoUrl } = req.body;

      const updateData: any = { updatedAt: new Date() };
      
      if (configuracoes !== undefined) updateData.configuracoes = configuracoes;
      if (token100ms !== undefined) updateData.token100ms = token100ms;
      if (appAccessKey !== undefined) updateData.appAccessKey = appAccessKey;
      if (appSecret !== undefined) updateData.appSecret = appSecret;
      if (nome !== undefined) updateData.nome = nome;
      if (email !== undefined) updateData.email = email;
      if (telefone !== undefined) updateData.telefone = telefone;
      if (logoUrl !== undefined) updateData.logoUrl = logoUrl;

      const [updatedTenant] = await db
        .update(tenants)
        .set(updateData)
        .where(eq(tenants.id, req.tenant!.id))
        .returning();

      return res.json(updatedTenant);
    } catch (error) {
      console.error("[Tenant] Update tenant error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // GET /api/tenants/usuarios
  app.get("/api/tenants/usuarios", requireAuth, requireTenant, async (req: Request, res: Response) => {
    try {
      const usuarios = await db
        .select()
        .from(usuariosTenant)
        .where(eq(usuariosTenant.tenantId, req.tenant!.id));

      return res.json(usuarios);
    } catch (error) {
      console.error("[Tenant] List users error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // POST /api/tenants/usuarios
  app.post("/api/tenants/usuarios", requireAuth, requireTenant, async (req: Request, res: Response) => {
    try {
      const { nome, email, telefone, role, password } = req.body;

      if (!nome || !email) {
        return res.status(400).json({ message: "Nome e email são obrigatórios" });
      }

      // Check if email already exists in tenant
      const [existingUsuario] = await db
        .select()
        .from(usuariosTenant)
        .where(and(
          eq(usuariosTenant.tenantId, req.tenant!.id),
          eq(usuariosTenant.email, email)
        ))
        .limit(1);

      if (existingUsuario) {
        return res.status(409).json({ message: "Email já cadastrado neste tenant" });
      }

      let userId = null;

      // If password provided, create a user account
      if (password) {
        const [existingUser] = await db
          .select()
          .from(users)
          .where(eq(users.username, email))
          .limit(1);

        if (existingUser) {
          userId = existingUser.id;
        } else {
          const hashedPassword = await bcrypt.hash(password, 10);
          const [newUser] = await db
            .insert(users)
            .values({
              username: email,
              password: hashedPassword,
            })
            .returning();
          userId = newUser.id;
        }
      }

      const [newUsuario] = await db
        .insert(usuariosTenant)
        .values({
          tenantId: req.tenant!.id,
          userId,
          nome,
          email,
          telefone,
          role: role || 'user',
        })
        .returning();

      return res.status(201).json(newUsuario);
    } catch (error) {
      console.error("[Tenant] Add user error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // ==================== REUNIOES ROUTES ====================

  // GET /api/reunioes
  app.get("/api/reunioes", requireAuth, requireTenant, async (req: Request, res: Response) => {
    try {
      const { status, data_inicio, data_fim } = req.query;

      let conditions = [eq(reunioes.tenantId, req.tenant!.id)];

      if (status) {
        conditions.push(eq(reunioes.status, status as string));
      }

      if (data_inicio) {
        conditions.push(gte(reunioes.dataInicio, new Date(data_inicio as string)));
      }

      if (data_fim) {
        conditions.push(lte(reunioes.dataInicio, new Date(data_fim as string)));
      }

      const reunioesList = await db
        .select()
        .from(reunioes)
        .where(and(...conditions))
        .orderBy(reunioes.dataInicio);

      return res.json(reunioesList);
    } catch (error) {
      console.error("[Reunioes] List error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // POST /api/reunioes
  app.post("/api/reunioes", requireAuth, requireTenant, async (req: Request, res: Response) => {
    try {
      const { titulo, descricao, dataInicio, dataFim, duracao, nome, email, telefone, participantes } = req.body;

      if (!dataInicio || !dataFim) {
        return res.status(400).json({ message: "Data de início e fim são obrigatórias" });
      }

      const inicio = new Date(dataInicio);
      const fim = new Date(dataFim);

      // Check availability
      const conflitos = await db
        .select()
        .from(reunioes)
        .where(and(
          eq(reunioes.tenantId, req.tenant!.id),
          eq(reunioes.status, 'agendada'),
          lte(reunioes.dataInicio, fim),
          gte(reunioes.dataFim, inicio)
        ));

      if (conflitos.length > 0) {
        return res.status(409).json({ message: "Já existe uma reunião agendada para este horário" });
      }

      let roomId100ms = null;
      let linkReuniao = null;

      // Create 100ms room if credentials are configured
      if (req.tenant!.appAccessKey && req.tenant!.appSecret) {
        try {
          const templateId = (req.tenant!.configuracoes as any)?.templateId100ms || 'default';
          const sala = await criarSala(
            `reuniao-${Date.now()}`,
            templateId,
            req.tenant!.appAccessKey,
            req.tenant!.appSecret
          );
          roomId100ms = sala.id;
          linkReuniao = `${process.env.REPLIT_DEV_DOMAIN || ''}/reuniao/${sala.id}`;
        } catch (err) {
          console.error("[Reunioes] Error creating 100ms room:", err);
        }
      }

      const [novaReuniao] = await db
        .insert(reunioes)
        .values({
          tenantId: req.tenant!.id,
          usuarioId: req.user!.usuarioTenantId,
          titulo,
          descricao,
          dataInicio: inicio,
          dataFim: fim,
          duracao: duracao || Math.round((fim.getTime() - inicio.getTime()) / 60000),
          nome,
          email,
          telefone,
          participantes: participantes || [],
          roomId100ms,
          linkReuniao,
          status: 'agendada',
        })
        .returning();

      // Notify n8n
      await notificarReuniaoAgendada(novaReuniao);

      return res.status(201).json(novaReuniao);
    } catch (error) {
      console.error("[Reunioes] Create error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // POST /api/reunioes/verificar-disponibilidade
  app.post("/api/reunioes/verificar-disponibilidade", requireAuth, requireTenant, async (req: Request, res: Response) => {
    try {
      const { dataInicio, dataFim } = req.body;

      if (!dataInicio || !dataFim) {
        return res.status(400).json({ message: "Data de início e fim são obrigatórias" });
      }

      const inicio = new Date(dataInicio);
      const fim = new Date(dataFim);

      const conflitos = await db
        .select()
        .from(reunioes)
        .where(and(
          eq(reunioes.tenantId, req.tenant!.id),
          eq(reunioes.status, 'agendada'),
          lte(reunioes.dataInicio, fim),
          gte(reunioes.dataFim, inicio)
        ));

      return res.json({
        disponivel: conflitos.length === 0,
        conflitos: conflitos.map(r => ({
          id: r.id,
          titulo: r.titulo,
          dataInicio: r.dataInicio,
          dataFim: r.dataFim,
        })),
      });
    } catch (error) {
      console.error("[Reunioes] Check availability error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // GET /api/reunioes/:id
  app.get("/api/reunioes/:id", requireAuth, requireTenant, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;

      const [reuniao] = await db
        .select()
        .from(reunioes)
        .where(and(
          eq(reunioes.id, id),
          eq(reunioes.tenantId, req.tenant!.id)
        ))
        .limit(1);

      if (!reuniao) {
        return res.status(404).json({ message: "Reunião não encontrada" });
      }

      return res.json(reuniao);
    } catch (error) {
      console.error("[Reunioes] Get error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // PATCH /api/reunioes/:id
  app.patch("/api/reunioes/:id", requireAuth, requireTenant, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { titulo, descricao, dataInicio, dataFim, duracao, nome, email, telefone, participantes, status } = req.body;

      const [existingReuniao] = await db
        .select()
        .from(reunioes)
        .where(and(
          eq(reunioes.id, id),
          eq(reunioes.tenantId, req.tenant!.id)
        ))
        .limit(1);

      if (!existingReuniao) {
        return res.status(404).json({ message: "Reunião não encontrada" });
      }

      const updateData: any = { updatedAt: new Date() };

      if (titulo !== undefined) updateData.titulo = titulo;
      if (descricao !== undefined) updateData.descricao = descricao;
      if (dataInicio !== undefined) updateData.dataInicio = new Date(dataInicio);
      if (dataFim !== undefined) updateData.dataFim = new Date(dataFim);
      if (duracao !== undefined) updateData.duracao = duracao;
      if (nome !== undefined) updateData.nome = nome;
      if (email !== undefined) updateData.email = email;
      if (telefone !== undefined) updateData.telefone = telefone;
      if (participantes !== undefined) updateData.participantes = participantes;
      if (status !== undefined) updateData.status = status;

      const [updatedReuniao] = await db
        .update(reunioes)
        .set(updateData)
        .where(eq(reunioes.id, id))
        .returning();

      return res.json(updatedReuniao);
    } catch (error) {
      console.error("[Reunioes] Update error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // DELETE /api/reunioes/:id
  app.delete("/api/reunioes/:id", requireAuth, requireTenant, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;

      const [reuniao] = await db
        .select()
        .from(reunioes)
        .where(and(
          eq(reunioes.id, id),
          eq(reunioes.tenantId, req.tenant!.id)
        ))
        .limit(1);

      if (!reuniao) {
        return res.status(404).json({ message: "Reunião não encontrada" });
      }

      // Disable 100ms room if exists
      if (reuniao.roomId100ms && req.tenant!.appAccessKey && req.tenant!.appSecret) {
        try {
          await desativarSala(reuniao.roomId100ms, req.tenant!.appAccessKey, req.tenant!.appSecret);
        } catch (err) {
          console.error("[Reunioes] Error disabling 100ms room:", err);
        }
      }

      // Update status to cancelled
      const [cancelledReuniao] = await db
        .update(reunioes)
        .set({ status: 'cancelada', updatedAt: new Date() })
        .where(eq(reunioes.id, id))
        .returning();

      // Notify n8n
      await notificarReuniaoFinalizada(cancelledReuniao);

      return res.json({ message: "Reunião cancelada com sucesso", reuniao: cancelledReuniao });
    } catch (error) {
      console.error("[Reunioes] Delete error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // GET /api/reunioes/:id/token-100ms
  app.get("/api/reunioes/:id/token-100ms", requireAuth, requireTenant, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { role } = req.query;

      const [reuniao] = await db
        .select()
        .from(reunioes)
        .where(and(
          eq(reunioes.id, id),
          eq(reunioes.tenantId, req.tenant!.id)
        ))
        .limit(1);

      if (!reuniao) {
        return res.status(404).json({ message: "Reunião não encontrada" });
      }

      if (!reuniao.roomId100ms) {
        return res.status(400).json({ message: "Reunião não possui sala 100ms configurada" });
      }

      if (!req.tenant!.appAccessKey || !req.tenant!.appSecret) {
        return res.status(400).json({ message: "Credenciais 100ms não configuradas" });
      }

      const token = gerarTokenParticipante(
        reuniao.roomId100ms,
        req.user!.id,
        (role as string) || 'guest',
        req.tenant!.appAccessKey,
        req.tenant!.appSecret
      );

      return res.json({ token, roomId: reuniao.roomId100ms });
    } catch (error) {
      console.error("[Reunioes] Generate token error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // ==================== INSTANT MEETING ====================

  // POST /api/reunioes/instantanea - Create instant meeting (like Google Meet)
  app.post("/api/reunioes/instantanea", requireAuth, requireTenant, async (req: Request, res: Response) => {
    try {
      const { titulo, duracao } = req.body;
      
      const now = new Date();
      const endTime = new Date(now.getTime() + (duracao || 60) * 60000);

      let roomId100ms = null;
      let linkReuniao = null;

      if (req.tenant!.appAccessKey && req.tenant!.appSecret) {
        try {
          const templateId = (req.tenant!.configuracoes as any)?.templateId100ms || 'default';
          const sala = await criarSala(
            `instantanea-${Date.now()}`,
            templateId,
            req.tenant!.appAccessKey,
            req.tenant!.appSecret
          );
          roomId100ms = sala.id;
          const domain = process.env.REPLIT_DEV_DOMAIN || process.env.REPLIT_DOMAINS?.split(',')[0] || '';
          linkReuniao = domain ? `https://${domain}/reuniao/${sala.id}` : `/reuniao/${sala.id}`;
        } catch (err) {
          console.error("[Reunioes] Error creating 100ms room:", err);
        }
      }

      const [novaReuniao] = await db
        .insert(reunioes)
        .values({
          tenantId: req.tenant!.id,
          usuarioId: req.user!.usuarioTenantId,
          titulo: titulo || 'Reunião Instantânea',
          dataInicio: now,
          dataFim: endTime,
          duracao: duracao || 60,
          roomId100ms,
          linkReuniao,
          status: 'em_andamento',
        })
        .returning();

      await notificarReuniaoIniciada(novaReuniao);

      return res.status(201).json(novaReuniao);
    } catch (error) {
      console.error("[Reunioes] Instant meeting error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // ==================== PUBLIC API ROUTES (for n8n/webhooks) ====================

  // POST /api/public/reunioes - Create meeting via public API (for n8n)
  app.post("/api/public/reunioes", async (req: Request, res: Response) => {
    try {
      const { titulo, descricao, dataInicio, dataFim, duracao, nome, email, telefone, participantes, tenantSlug } = req.body;

      if (!dataInicio || !dataFim) {
        return res.status(400).json({ message: "Data de início e fim são obrigatórias" });
      }

      const slug = tenantSlug || 'meetflow';
      const [tenant] = await db
        .select()
        .from(tenants)
        .where(eq(tenants.slug, slug))
        .limit(1);

      if (!tenant) {
        return res.status(404).json({ message: "Tenant não encontrado" });
      }

      const inicio = new Date(dataInicio);
      const fim = new Date(dataFim);

      let roomId100ms = null;
      let linkReuniao = null;

      if (tenant.appAccessKey && tenant.appSecret) {
        try {
          const templateId = (tenant.configuracoes as any)?.templateId100ms || 'default';
          const sala = await criarSala(
            `reuniao-${Date.now()}`,
            templateId,
            tenant.appAccessKey,
            tenant.appSecret
          );
          roomId100ms = sala.id;
          const domain = process.env.REPLIT_DEV_DOMAIN || process.env.REPLIT_DOMAINS?.split(',')[0] || '';
          linkReuniao = domain ? `https://${domain}/reuniao/${sala.id}` : `/reuniao/${sala.id}`;
        } catch (err) {
          console.error("[Public API] Error creating 100ms room:", err);
        }
      }

      const [novaReuniao] = await db
        .insert(reunioes)
        .values({
          tenantId: tenant.id,
          titulo: titulo || 'Reunião via API',
          descricao,
          dataInicio: inicio,
          dataFim: fim,
          duracao: duracao || Math.round((fim.getTime() - inicio.getTime()) / 60000),
          nome,
          email,
          telefone,
          participantes: participantes || [],
          roomId100ms,
          linkReuniao,
          status: 'agendada',
        })
        .returning();

      await notificarReuniaoAgendada(novaReuniao);

      return res.status(201).json({
        success: true,
        reuniao: novaReuniao,
        message: "Reunião criada com sucesso via API"
      });
    } catch (error) {
      console.error("[Public API] Create meeting error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // GET /api/public/reunioes - List meetings via public API
  app.get("/api/public/reunioes", async (req: Request, res: Response) => {
    try {
      const { tenantSlug, status, data_inicio, data_fim } = req.query;

      const slug = (tenantSlug as string) || 'meetflow';
      const [tenant] = await db
        .select()
        .from(tenants)
        .where(eq(tenants.slug, slug))
        .limit(1);

      if (!tenant) {
        return res.status(404).json({ message: "Tenant não encontrado" });
      }

      let conditions = [eq(reunioes.tenantId, tenant.id)];

      if (status) {
        conditions.push(eq(reunioes.status, status as string));
      }

      if (data_inicio) {
        conditions.push(gte(reunioes.dataInicio, new Date(data_inicio as string)));
      }

      if (data_fim) {
        conditions.push(lte(reunioes.dataInicio, new Date(data_fim as string)));
      }

      const reunioesList = await db
        .select()
        .from(reunioes)
        .where(and(...conditions))
        .orderBy(reunioes.dataInicio);

      return res.json(reunioesList);
    } catch (error) {
      console.error("[Public API] List meetings error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // ==================== WEBHOOKS ROUTES ====================

  // POST /api/webhooks/reuniao-iniciada
  app.post("/api/webhooks/reuniao-iniciada", async (req: Request, res: Response) => {
    try {
      const { reuniaoId, roomId } = req.body;

      if (!reuniaoId && !roomId) {
        return res.status(400).json({ message: "reuniaoId ou roomId é obrigatório" });
      }

      let reuniao;
      if (reuniaoId) {
        [reuniao] = await db
          .select()
          .from(reunioes)
          .where(eq(reunioes.id, reuniaoId))
          .limit(1);
      } else {
        [reuniao] = await db
          .select()
          .from(reunioes)
          .where(eq(reunioes.roomId100ms, roomId))
          .limit(1);
      }

      if (!reuniao) {
        return res.status(404).json({ message: "Reunião não encontrada" });
      }

      const [updatedReuniao] = await db
        .update(reunioes)
        .set({ status: 'em_andamento', updatedAt: new Date() })
        .where(eq(reunioes.id, reuniao.id))
        .returning();

      await notificarReuniaoIniciada(updatedReuniao);

      return res.json({ message: "Status atualizado com sucesso", reuniao: updatedReuniao });
    } catch (error) {
      console.error("[Webhooks] Reuniao iniciada error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // POST /api/webhooks/reuniao-finalizada
  app.post("/api/webhooks/reuniao-finalizada", async (req: Request, res: Response) => {
    try {
      const { reuniaoId, roomId, gravacaoUrl, duracao } = req.body;

      if (!reuniaoId && !roomId) {
        return res.status(400).json({ message: "reuniaoId ou roomId é obrigatório" });
      }

      let reuniao;
      if (reuniaoId) {
        [reuniao] = await db
          .select()
          .from(reunioes)
          .where(eq(reunioes.id, reuniaoId))
          .limit(1);
      } else {
        [reuniao] = await db
          .select()
          .from(reunioes)
          .where(eq(reunioes.roomId100ms, roomId))
          .limit(1);
      }

      if (!reuniao) {
        return res.status(404).json({ message: "Reunião não encontrada" });
      }

      const updateData: any = {
        status: 'finalizada',
        updatedAt: new Date(),
      };

      if (gravacaoUrl) updateData.gravacaoUrl = gravacaoUrl;
      if (duracao) updateData.duracao = duracao;

      const [updatedReuniao] = await db
        .update(reunioes)
        .set(updateData)
        .where(eq(reunioes.id, reuniao.id))
        .returning();

      await notificarReuniaoFinalizada(updatedReuniao, gravacaoUrl);

      return res.json({ message: "Reunião finalizada com sucesso", reuniao: updatedReuniao });
    } catch (error) {
      console.error("[Webhooks] Reuniao finalizada error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // POST /api/webhooks/transcricao-completa
  app.post("/api/webhooks/transcricao-completa", async (req: Request, res: Response) => {
    try {
      const { reuniaoId, roomId, transcricaoCompleta, resumo, topicos, acoes } = req.body;

      if (!reuniaoId && !roomId) {
        return res.status(400).json({ message: "reuniaoId ou roomId é obrigatório" });
      }

      let reuniao;
      if (reuniaoId) {
        [reuniao] = await db
          .select()
          .from(reunioes)
          .where(eq(reunioes.id, reuniaoId))
          .limit(1);
      } else {
        [reuniao] = await db
          .select()
          .from(reunioes)
          .where(eq(reunioes.roomId100ms, roomId))
          .limit(1);
      }

      if (!reuniao) {
        return res.status(404).json({ message: "Reunião não encontrada" });
      }

      const [novaTranscricao] = await db
        .insert(transcricoes)
        .values({
          reuniaoId: reuniao.id,
          tenantId: reuniao.tenantId,
          transcricaoCompleta,
          resumo,
          topicos,
          acoes,
        })
        .returning();

      return res.status(201).json({ message: "Transcrição salva com sucesso", transcricao: novaTranscricao });
    } catch (error) {
      console.error("[Webhooks] Transcricao completa error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // ==================== MEETING TYPES ROUTES (Authenticated) ====================

  // GET /api/meeting-types - List meeting types for tenant
  app.get("/api/meeting-types", requireAuth, requireTenant, async (req: Request, res: Response) => {
    try {
      const types = await db
        .select()
        .from(meetingTypes)
        .where(eq(meetingTypes.tenantId, req.tenant!.id))
        .orderBy(desc(meetingTypes.createdAt));

      return res.json(types);
    } catch (error) {
      console.error("[MeetingTypes] List error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // POST /api/meeting-types - Create new meeting type
  app.post("/api/meeting-types", requireAuth, requireTenant, async (req: Request, res: Response) => {
    try {
      const { title, description, duration, bufferBefore, bufferAfter, availabilityConfig, locationType, locationConfig, welcomeTitle, welcomeMessage, welcomeConfig, bookingFields, designConfig, confirmationPageId } = req.body;

      if (!title) {
        return res.status(400).json({ message: "Título é obrigatório" });
      }

      const slug = generateSlug(title);

      const [newMeetingType] = await db
        .insert(meetingTypes)
        .values({
          tenantId: req.tenant!.id,
          title,
          slug,
          description,
          duration: duration || 30,
          bufferBefore: bufferBefore || 0,
          bufferAfter: bufferAfter || 0,
          availabilityConfig: availabilityConfig || {
            weekdays: [1, 2, 3, 4, 5],
            timeSlots: [{ start: "09:00", end: "12:00" }, { start: "14:00", end: "18:00" }],
            timezone: "America/Sao_Paulo",
            exceptions: []
          },
          locationType: locationType || "video",
          locationConfig: locationConfig || { provider: "100ms", customUrl: "", address: "" },
          welcomeTitle,
          welcomeMessage,
          welcomeConfig,
          bookingFields: bookingFields || [
            { id: "nome", type: "short_text", title: "Nome completo", required: true },
            { id: "email", type: "email", title: "E-mail", required: true },
            { id: "telefone", type: "phone_number", title: "WhatsApp", required: true },
            { id: "motivo", type: "textarea", title: "Motivo da reunião", required: false }
          ],
          designConfig,
          confirmationPageId,
          isPublic: false,
          isActive: true,
        })
        .returning();

      return res.status(201).json(newMeetingType);
    } catch (error) {
      console.error("[MeetingTypes] Create error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // GET /api/meeting-types/:id - Get single meeting type
  app.get("/api/meeting-types/:id", requireAuth, requireTenant, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;

      const [meetingType] = await db
        .select()
        .from(meetingTypes)
        .where(and(
          eq(meetingTypes.id, id),
          eq(meetingTypes.tenantId, req.tenant!.id)
        ))
        .limit(1);

      if (!meetingType) {
        return res.status(404).json({ message: "Tipo de reunião não encontrado" });
      }

      return res.json(meetingType);
    } catch (error) {
      console.error("[MeetingTypes] Get error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // PATCH /api/meeting-types/:id - Update meeting type
  app.patch("/api/meeting-types/:id", requireAuth, requireTenant, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { title, description, duration, bufferBefore, bufferAfter, availabilityConfig, locationType, locationConfig, welcomeTitle, welcomeMessage, welcomeConfig, bookingFields, designConfig, confirmationPageId, isActive } = req.body;

      const [existing] = await db
        .select()
        .from(meetingTypes)
        .where(and(
          eq(meetingTypes.id, id),
          eq(meetingTypes.tenantId, req.tenant!.id)
        ))
        .limit(1);

      if (!existing) {
        return res.status(404).json({ message: "Tipo de reunião não encontrado" });
      }

      const updateData: any = { updatedAt: new Date() };

      if (title !== undefined) {
        updateData.title = title;
        updateData.slug = generateSlug(title);
      }
      if (description !== undefined) updateData.description = description;
      if (duration !== undefined) updateData.duration = duration;
      if (bufferBefore !== undefined) updateData.bufferBefore = bufferBefore;
      if (bufferAfter !== undefined) updateData.bufferAfter = bufferAfter;
      if (availabilityConfig !== undefined) updateData.availabilityConfig = availabilityConfig;
      if (locationType !== undefined) updateData.locationType = locationType;
      if (locationConfig !== undefined) updateData.locationConfig = locationConfig;
      if (welcomeTitle !== undefined) updateData.welcomeTitle = welcomeTitle;
      if (welcomeMessage !== undefined) updateData.welcomeMessage = welcomeMessage;
      if (welcomeConfig !== undefined) updateData.welcomeConfig = welcomeConfig;
      if (bookingFields !== undefined) updateData.bookingFields = bookingFields;
      if (designConfig !== undefined) updateData.designConfig = designConfig;
      if (confirmationPageId !== undefined) updateData.confirmationPageId = confirmationPageId;
      if (isActive !== undefined) updateData.isActive = isActive;

      const [updated] = await db
        .update(meetingTypes)
        .set(updateData)
        .where(eq(meetingTypes.id, id))
        .returning();

      return res.json(updated);
    } catch (error) {
      console.error("[MeetingTypes] Update error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // DELETE /api/meeting-types/:id - Delete meeting type
  app.delete("/api/meeting-types/:id", requireAuth, requireTenant, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;

      const [existing] = await db
        .select()
        .from(meetingTypes)
        .where(and(
          eq(meetingTypes.id, id),
          eq(meetingTypes.tenantId, req.tenant!.id)
        ))
        .limit(1);

      if (!existing) {
        return res.status(404).json({ message: "Tipo de reunião não encontrado" });
      }

      await db.delete(meetingTenantMapping).where(eq(meetingTenantMapping.meetingTypeId, id));
      await db.delete(meetingTypes).where(eq(meetingTypes.id, id));

      return res.json({ message: "Tipo de reunião excluído com sucesso" });
    } catch (error) {
      console.error("[MeetingTypes] Delete error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // POST /api/meeting-types/:id/publish - Publish/unpublish meeting type
  app.post("/api/meeting-types/:id/publish", requireAuth, requireTenant, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { isPublic } = req.body;

      const [existing] = await db
        .select()
        .from(meetingTypes)
        .where(and(
          eq(meetingTypes.id, id),
          eq(meetingTypes.tenantId, req.tenant!.id)
        ))
        .limit(1);

      if (!existing) {
        return res.status(404).json({ message: "Tipo de reunião não encontrado" });
      }

      const [updated] = await db
        .update(meetingTypes)
        .set({ isPublic: isPublic !== false, updatedAt: new Date() })
        .where(eq(meetingTypes.id, id))
        .returning();

      if (isPublic !== false) {
        const [existingMapping] = await db
          .select()
          .from(meetingTenantMapping)
          .where(eq(meetingTenantMapping.meetingTypeId, id))
          .limit(1);

        if (existingMapping) {
          await db
            .update(meetingTenantMapping)
            .set({
              isPublic: true,
              slug: updated.slug,
              companySlug: req.tenant!.slug,
              updatedAt: new Date()
            })
            .where(eq(meetingTenantMapping.meetingTypeId, id));
        } else {
          await db
            .insert(meetingTenantMapping)
            .values({
              meetingTypeId: id,
              tenantId: req.tenant!.id,
              slug: updated.slug,
              companySlug: req.tenant!.slug,
              isPublic: true,
            });
        }
      } else {
        await db
          .update(meetingTenantMapping)
          .set({ isPublic: false, updatedAt: new Date() })
          .where(eq(meetingTenantMapping.meetingTypeId, id));
      }

      const publicUrl = isPublic !== false ? `/agendar/${req.tenant!.slug}/${updated.slug}` : null;

      return res.json({ ...updated, publicUrl });
    } catch (error) {
      console.error("[MeetingTypes] Publish error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // ==================== PUBLIC BOOKING ROUTES (No auth required) ====================

  // GET /api/public/agendar/:companySlug/:meetingSlug - Get meeting type by public URL
  app.get("/api/public/agendar/:companySlug/:meetingSlug", async (req: Request, res: Response) => {
    try {
      const { companySlug, meetingSlug } = req.params;

      const [tenant] = await db
        .select()
        .from(tenants)
        .where(eq(tenants.slug, companySlug))
        .limit(1);

      if (!tenant) {
        return res.status(404).json({ message: "Empresa não encontrada" });
      }

      const [mapping] = await db
        .select()
        .from(meetingTenantMapping)
        .where(and(
          eq(meetingTenantMapping.companySlug, companySlug),
          eq(meetingTenantMapping.slug, meetingSlug),
          eq(meetingTenantMapping.isPublic, true)
        ))
        .limit(1);

      if (!mapping) {
        return res.status(404).json({ message: "Tipo de reunião não encontrado ou não está público" });
      }

      const [meetingType] = await db
        .select()
        .from(meetingTypes)
        .where(and(
          eq(meetingTypes.id, mapping.meetingTypeId),
          eq(meetingTypes.isActive, true)
        ))
        .limit(1);

      if (!meetingType) {
        return res.status(404).json({ message: "Tipo de reunião não está ativo" });
      }

      let confirmationPage = null;
      if (meetingType.confirmationPageId) {
        const [page] = await db
          .select()
          .from(meetingConfirmationPages)
          .where(eq(meetingConfirmationPages.id, meetingType.confirmationPageId))
          .limit(1);
        confirmationPage = page;
      }

      return res.json({
        meetingType: {
          id: meetingType.id,
          title: meetingType.title,
          description: meetingType.description,
          duration: meetingType.duration,
          availabilityConfig: meetingType.availabilityConfig,
          locationType: meetingType.locationType,
          welcomeTitle: meetingType.welcomeTitle,
          welcomeMessage: meetingType.welcomeMessage,
          welcomeConfig: meetingType.welcomeConfig,
          bookingFields: meetingType.bookingFields,
          designConfig: meetingType.designConfig,
        },
        company: {
          name: tenant.nome,
          slug: tenant.slug,
          logo: tenant.logoUrl,
        },
        confirmationPage,
      });
    } catch (error) {
      console.error("[PublicBooking] Get meeting type error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // GET /api/public/agendar/:companySlug/:meetingSlug/availability - Get available slots
  app.get("/api/public/agendar/:companySlug/:meetingSlug/availability", async (req: Request, res: Response) => {
    try {
      const { companySlug, meetingSlug } = req.params;
      const { startDate, endDate } = req.query;

      if (!startDate) {
        return res.status(400).json({ message: "startDate é obrigatório" });
      }

      const [mapping] = await db
        .select()
        .from(meetingTenantMapping)
        .where(and(
          eq(meetingTenantMapping.companySlug, companySlug),
          eq(meetingTenantMapping.slug, meetingSlug),
          eq(meetingTenantMapping.isPublic, true)
        ))
        .limit(1);

      if (!mapping) {
        return res.status(404).json({ message: "Tipo de reunião não encontrado" });
      }

      const [meetingType] = await db
        .select()
        .from(meetingTypes)
        .where(and(
          eq(meetingTypes.id, mapping.meetingTypeId),
          eq(meetingTypes.isActive, true)
        ))
        .limit(1);

      if (!meetingType) {
        return res.status(404).json({ message: "Tipo de reunião não está ativo" });
      }

      const start = new Date(startDate as string);
      const end = endDate ? new Date(endDate as string) : new Date(start.getTime() + 30 * 24 * 60 * 60 * 1000);

      const existingBookings = await db
        .select({
          scheduledDate: meetingBookings.scheduledDate,
          scheduledTime: meetingBookings.scheduledTime,
          duration: meetingBookings.duration,
        })
        .from(meetingBookings)
        .where(and(
          eq(meetingBookings.meetingTypeId, meetingType.id),
          gte(meetingBookings.scheduledDateTime, start),
          lte(meetingBookings.scheduledDateTime, end),
          eq(meetingBookings.status, 'confirmed')
        ));

      const availabilityConfig = meetingType.availabilityConfig as AvailabilityConfig;
      const availability: { date: string; slots: string[] }[] = [];

      const currentDate = new Date(start);
      while (currentDate <= end) {
        const dateStr = currentDate.toISOString().split('T')[0];
        const dayBookings = existingBookings.filter(b => b.scheduledDate === dateStr);

        const slots = calculateAvailableSlots(
          availabilityConfig,
          currentDate,
          meetingType.duration,
          dayBookings,
          meetingType.bufferBefore || 0,
          meetingType.bufferAfter || 0
        );

        if (slots.length > 0) {
          availability.push({ date: dateStr, slots });
        }

        currentDate.setDate(currentDate.getDate() + 1);
      }

      return res.json({
        meetingTypeId: meetingType.id,
        duration: meetingType.duration,
        timezone: availabilityConfig.timezone,
        availability,
      });
    } catch (error) {
      console.error("[PublicBooking] Get availability error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // POST /api/public/bookings - Create a new booking (no auth required)
  app.post("/api/public/bookings", async (req: Request, res: Response) => {
    try {
      const { meetingTypeId, scheduledDate, scheduledTime, answers, timezone } = req.body;

      if (!meetingTypeId || !scheduledDate || !scheduledTime || !answers) {
        return res.status(400).json({ message: "Campos obrigatórios: meetingTypeId, scheduledDate, scheduledTime, answers" });
      }

      const [meetingType] = await db
        .select()
        .from(meetingTypes)
        .where(and(
          eq(meetingTypes.id, meetingTypeId),
          eq(meetingTypes.isPublic, true),
          eq(meetingTypes.isActive, true)
        ))
        .limit(1);

      if (!meetingType) {
        return res.status(404).json({ message: "Tipo de reunião não encontrado ou não está disponível" });
      }

      const [tenant] = await db
        .select()
        .from(tenants)
        .where(eq(tenants.id, meetingType.tenantId))
        .limit(1);

      if (!tenant) {
        return res.status(404).json({ message: "Empresa não encontrada" });
      }

      const [hour, minute] = scheduledTime.split(':').map(Number);
      const scheduledDateTime = new Date(scheduledDate);
      scheduledDateTime.setHours(hour, minute, 0, 0);

      const endDateTime = new Date(scheduledDateTime.getTime() + meetingType.duration * 60000);

      const contactName = answers.nome || answers.name || '';
      const contactEmail = answers.email || '';
      const contactPhone = answers.telefone || answers.phone || '';

      let roomId100ms = null;
      let linkReuniao = null;

      if (meetingType.locationType === 'video' && tenant.appAccessKey && tenant.appSecret) {
        try {
          const templateId = (tenant.configuracoes as any)?.templateId100ms || 'default';
          const sala = await criarSala(
            `booking-${Date.now()}`,
            templateId,
            tenant.appAccessKey,
            tenant.appSecret
          );
          roomId100ms = sala.id;
          const domain = process.env.REPLIT_DEV_DOMAIN || process.env.REPLIT_DOMAINS?.split(',')[0] || '';
          linkReuniao = `${domain ? `https://${domain}` : ''}/reuniao/${sala.id}`;
        } catch (err) {
          console.error("[PublicBooking] Error creating 100ms room:", err);
        }
      }

      const [novaReuniao] = await db
        .insert(reunioes)
        .values({
          tenantId: meetingType.tenantId,
          titulo: meetingType.title,
          descricao: meetingType.description || '',
          dataInicio: scheduledDateTime,
          dataFim: endDateTime,
          duracao: meetingType.duration,
          nome: contactName,
          email: contactEmail,
          telefone: contactPhone,
          participantes: [{ nome: contactName, email: contactEmail, telefone: contactPhone }],
          roomId100ms,
          linkReuniao,
          status: 'agendada',
          metadata: { bookingAnswers: answers, meetingTypeId },
        })
        .returning();

      const calendarLinks = generateCalendarLinks(
        meetingType.title,
        meetingType.description || '',
        scheduledDateTime,
        meetingType.duration,
        linkReuniao || ''
      );

      const [novaBooking] = await db
        .insert(meetingBookings)
        .values({
          tenantId: meetingType.tenantId,
          meetingTypeId,
          reuniaoId: novaReuniao.id,
          scheduledDate,
          scheduledTime,
          scheduledDateTime,
          duration: meetingType.duration,
          timezone: timezone || 'America/Sao_Paulo',
          status: 'confirmed',
          answers,
          contactName,
          contactEmail,
          contactPhone,
          locationUrl: linkReuniao,
          calendarLink: calendarLinks.google,
          metadata: { calendarLinks },
        })
        .returning();

      await notificarReuniaoAgendada(novaReuniao);
      await notificarBookingCriado(novaBooking, novaReuniao);

      let confirmationPage = null;
      if (meetingType.confirmationPageId) {
        const [page] = await db
          .select()
          .from(meetingConfirmationPages)
          .where(eq(meetingConfirmationPages.id, meetingType.confirmationPageId))
          .limit(1);
        confirmationPage = page;
      }

      return res.status(201).json({
        booking: novaBooking,
        reuniao: {
          id: novaReuniao.id,
          linkReuniao: novaReuniao.linkReuniao,
        },
        calendarLinks,
        confirmationPage,
        company: {
          name: tenant.nome,
          logo: tenant.logoUrl,
        },
      });
    } catch (error) {
      console.error("[PublicBooking] Create booking error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // ==================== BOOKINGS MANAGEMENT ROUTES (Authenticated) ====================

  // GET /api/bookings - List bookings for tenant
  app.get("/api/bookings", requireAuth, requireTenant, async (req: Request, res: Response) => {
    try {
      const { status, startDate, endDate, meetingTypeId } = req.query;

      let conditions = [eq(meetingBookings.tenantId, req.tenant!.id)];

      if (status) {
        conditions.push(eq(meetingBookings.status, status as string));
      }

      if (startDate) {
        conditions.push(gte(meetingBookings.scheduledDateTime, new Date(startDate as string)));
      }

      if (endDate) {
        conditions.push(lte(meetingBookings.scheduledDateTime, new Date(endDate as string)));
      }

      if (meetingTypeId) {
        conditions.push(eq(meetingBookings.meetingTypeId, meetingTypeId as string));
      }

      const bookings = await db
        .select()
        .from(meetingBookings)
        .where(and(...conditions))
        .orderBy(desc(meetingBookings.scheduledDateTime));

      return res.json(bookings);
    } catch (error) {
      console.error("[Bookings] List error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // GET /api/bookings/:id - Get single booking
  app.get("/api/bookings/:id", requireAuth, requireTenant, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;

      const [booking] = await db
        .select()
        .from(meetingBookings)
        .where(and(
          eq(meetingBookings.id, id),
          eq(meetingBookings.tenantId, req.tenant!.id)
        ))
        .limit(1);

      if (!booking) {
        return res.status(404).json({ message: "Agendamento não encontrado" });
      }

      let meetingType = null;
      if (booking.meetingTypeId) {
        const [mt] = await db
          .select()
          .from(meetingTypes)
          .where(eq(meetingTypes.id, booking.meetingTypeId))
          .limit(1);
        meetingType = mt;
      }

      let reuniao = null;
      if (booking.reuniaoId) {
        const [r] = await db
          .select()
          .from(reunioes)
          .where(eq(reunioes.id, booking.reuniaoId))
          .limit(1);
        reuniao = r;
      }

      return res.json({ booking, meetingType, reuniao });
    } catch (error) {
      console.error("[Bookings] Get error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // PATCH /api/bookings/:id - Update booking
  app.patch("/api/bookings/:id", requireAuth, requireTenant, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { status, notes, cancellationReason } = req.body;

      const [existing] = await db
        .select()
        .from(meetingBookings)
        .where(and(
          eq(meetingBookings.id, id),
          eq(meetingBookings.tenantId, req.tenant!.id)
        ))
        .limit(1);

      if (!existing) {
        return res.status(404).json({ message: "Agendamento não encontrado" });
      }

      const updateData: any = { updatedAt: new Date() };

      if (status !== undefined) updateData.status = status;
      if (notes !== undefined) updateData.notes = notes;
      if (cancellationReason !== undefined) updateData.cancellationReason = cancellationReason;

      const [updated] = await db
        .update(meetingBookings)
        .set(updateData)
        .where(eq(meetingBookings.id, id))
        .returning();

      if (existing.reuniaoId && status) {
        const reuniaoStatus = status === 'cancelled' ? 'cancelada' : status === 'confirmed' ? 'agendada' : status;
        await db
          .update(reunioes)
          .set({ status: reuniaoStatus, updatedAt: new Date() })
          .where(eq(reunioes.id, existing.reuniaoId));
      }

      return res.json(updated);
    } catch (error) {
      console.error("[Bookings] Update error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // PATCH /api/bookings/:id/status - Update booking status
  app.patch("/api/bookings/:id/status", requireAuth, requireTenant, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { status, cancellationReason } = req.body;

      if (!status) {
        return res.status(400).json({ message: "Status é obrigatório" });
      }

      const [existing] = await db
        .select()
        .from(meetingBookings)
        .where(and(
          eq(meetingBookings.id, id),
          eq(meetingBookings.tenantId, req.tenant!.id)
        ))
        .limit(1);

      if (!existing) {
        return res.status(404).json({ message: "Agendamento não encontrado" });
      }

      const updateData: any = { status, updatedAt: new Date() };
      if (cancellationReason) updateData.cancellationReason = cancellationReason;

      const [updated] = await db
        .update(meetingBookings)
        .set(updateData)
        .where(eq(meetingBookings.id, id))
        .returning();

      if (existing.reuniaoId) {
        const reuniaoStatus = status === 'cancelled' ? 'cancelada' : status === 'confirmed' ? 'agendada' : status;
        await db
          .update(reunioes)
          .set({ status: reuniaoStatus, updatedAt: new Date() })
          .where(eq(reunioes.id, existing.reuniaoId));
      }

      if (status === 'confirmed') {
        await notificarBookingConfirmado(updated);
      } else if (status === 'cancelled') {
        await notificarBookingCancelado(updated, cancellationReason);
      }

      return res.json(updated);
    } catch (error) {
      console.error("[Bookings] Update status error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // PATCH /api/bookings/:id/cancel - Cancel booking
  app.patch("/api/bookings/:id/cancel", requireAuth, requireTenant, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { cancellationReason } = req.body;

      const [existing] = await db
        .select()
        .from(meetingBookings)
        .where(and(
          eq(meetingBookings.id, id),
          eq(meetingBookings.tenantId, req.tenant!.id)
        ))
        .limit(1);

      if (!existing) {
        return res.status(404).json({ message: "Agendamento não encontrado" });
      }

      const [updated] = await db
        .update(meetingBookings)
        .set({
          status: 'cancelled',
          cancellationReason: cancellationReason || '',
          updatedAt: new Date()
        })
        .where(eq(meetingBookings.id, id))
        .returning();

      if (existing.reuniaoId) {
        await db
          .update(reunioes)
          .set({ status: 'cancelada', updatedAt: new Date() })
          .where(eq(reunioes.id, existing.reuniaoId));
      }

      await notificarBookingCancelado(updated, cancellationReason);

      return res.json(updated);
    } catch (error) {
      console.error("[Bookings] Cancel error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // PATCH /api/bookings/:id/notes - Update booking notes
  app.patch("/api/bookings/:id/notes", requireAuth, requireTenant, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { notes } = req.body;

      const [existing] = await db
        .select()
        .from(meetingBookings)
        .where(and(
          eq(meetingBookings.id, id),
          eq(meetingBookings.tenantId, req.tenant!.id)
        ))
        .limit(1);

      if (!existing) {
        return res.status(404).json({ message: "Agendamento não encontrado" });
      }

      const [updated] = await db
        .update(meetingBookings)
        .set({ notes, updatedAt: new Date() })
        .where(eq(meetingBookings.id, id))
        .returning();

      return res.json(updated);
    } catch (error) {
      console.error("[Bookings] Update notes error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // POST /api/bookings/:id/confirm - Confirm a booking
  app.post("/api/bookings/:id/confirm", requireAuth, requireTenant, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;

      const [existing] = await db
        .select()
        .from(meetingBookings)
        .where(and(
          eq(meetingBookings.id, id),
          eq(meetingBookings.tenantId, req.tenant!.id)
        ))
        .limit(1);

      if (!existing) {
        return res.status(404).json({ message: "Agendamento não encontrado" });
      }

      const [updated] = await db
        .update(meetingBookings)
        .set({ status: 'confirmed', updatedAt: new Date() })
        .where(eq(meetingBookings.id, id))
        .returning();

      if (existing.reuniaoId) {
        await db
          .update(reunioes)
          .set({ status: 'agendada', updatedAt: new Date() })
          .where(eq(reunioes.id, existing.reuniaoId));
      }

      await notificarBookingConfirmado(updated);

      return res.json({ message: "Agendamento confirmado com sucesso", booking: updated });
    } catch (error) {
      console.error("[Bookings] Confirm error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // POST /api/bookings/:id/cancel - Cancel a booking
  app.post("/api/bookings/:id/cancel", requireAuth, requireTenant, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { reason } = req.body;

      const [existing] = await db
        .select()
        .from(meetingBookings)
        .where(and(
          eq(meetingBookings.id, id),
          eq(meetingBookings.tenantId, req.tenant!.id)
        ))
        .limit(1);

      if (!existing) {
        return res.status(404).json({ message: "Agendamento não encontrado" });
      }

      const [updated] = await db
        .update(meetingBookings)
        .set({
          status: 'cancelled',
          cancellationReason: reason || '',
          updatedAt: new Date()
        })
        .where(eq(meetingBookings.id, id))
        .returning();

      if (existing.reuniaoId) {
        const [reuniao] = await db
          .select()
          .from(reunioes)
          .where(eq(reunioes.id, existing.reuniaoId))
          .limit(1);

        if (reuniao) {
          await db
            .update(reunioes)
            .set({ status: 'cancelada', updatedAt: new Date() })
            .where(eq(reunioes.id, existing.reuniaoId));

          if (reuniao.roomId100ms && req.tenant!.appAccessKey && req.tenant!.appSecret) {
            try {
              await desativarSala(reuniao.roomId100ms, req.tenant!.appAccessKey, req.tenant!.appSecret);
            } catch (err) {
              console.error("[Bookings] Error disabling 100ms room:", err);
            }
          }

          await notificarReuniaoFinalizada(reuniao);
        }
      }

      await notificarBookingCancelado(updated, reason);

      return res.json({ message: "Agendamento cancelado com sucesso", booking: updated });
    } catch (error) {
      console.error("[Bookings] Cancel error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // ==================== PUBLIC MEETING ROOM ROUTES (No auth required) ====================

  // GET /api/public/reuniao/:companySlug/:roomId - Get public meeting room info
  app.get("/api/public/reuniao/:companySlug/:roomId", async (req: Request, res: Response) => {
    try {
      const { companySlug, roomId } = req.params;

      const [tenant] = await db
        .select()
        .from(tenants)
        .where(eq(tenants.slug, companySlug))
        .limit(1);

      if (!tenant) {
        return res.status(404).json({ message: "Empresa não encontrada" });
      }

      const [reuniao] = await db
        .select()
        .from(reunioes)
        .where(and(
          eq(reunioes.tenantId, tenant.id),
          eq(reunioes.roomId100ms, roomId)
        ))
        .limit(1);

      if (!reuniao) {
        return res.status(404).json({ message: "Reunião não encontrada" });
      }

      const defaultDesignConfig = {
        colors: {
          primary: "hsl(221, 83%, 53%)",
          secondary: "hsl(210, 40%, 96%)",
          background: "hsl(0, 0%, 100%)",
          text: "hsl(222, 47%, 11%)",
          button: "hsl(221, 19%, 16%)",
          buttonText: "hsl(0, 0%, 100%)"
        },
        typography: {
          fontFamily: "Inter",
          titleSize: "2xl",
          textSize: "base"
        },
        logo: tenant.logoUrl,
        spacing: "comfortable"
      };

      return res.json({
        reuniao: {
          id: reuniao.id,
          titulo: reuniao.titulo,
          descricao: reuniao.descricao,
          dataInicio: reuniao.dataInicio,
          dataFim: reuniao.dataFim,
          duracao: reuniao.duracao,
          status: reuniao.status,
          roomId100ms: reuniao.roomId100ms,
          linkReuniao: reuniao.linkReuniao,
          nome: reuniao.nome,
          email: reuniao.email,
        },
        tenant: {
          id: tenant.id,
          nome: tenant.nome,
          slug: tenant.slug,
          logoUrl: tenant.logoUrl,
        },
        designConfig: defaultDesignConfig,
      });
    } catch (error) {
      console.error("[PublicMeetingRoom] Get room error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // POST /api/public/reuniao/:companySlug/:roomId/token - Generate 100ms token for participant
  app.post("/api/public/reuniao/:companySlug/:roomId/token", async (req: Request, res: Response) => {
    try {
      const { companySlug, roomId } = req.params;
      const { name } = req.body;

      if (!name) {
        return res.status(400).json({ message: "Nome é obrigatório" });
      }

      const [tenant] = await db
        .select()
        .from(tenants)
        .where(eq(tenants.slug, companySlug))
        .limit(1);

      if (!tenant) {
        return res.status(404).json({ message: "Empresa não encontrada" });
      }

      const [reuniao] = await db
        .select()
        .from(reunioes)
        .where(and(
          eq(reunioes.tenantId, tenant.id),
          eq(reunioes.roomId100ms, roomId)
        ))
        .limit(1);

      if (!reuniao) {
        return res.status(404).json({ message: "Reunião não encontrada" });
      }

      if (!tenant.appAccessKey || !tenant.appSecret) {
        return res.status(400).json({ message: "Configuração de videoconferência não disponível" });
      }

      const token = await gerarTokenParticipante(
        roomId,
        name,
        "guest",
        tenant.appAccessKey,
        tenant.appSecret
      );

      return res.json({ token });
    } catch (error) {
      console.error("[PublicMeetingRoom] Generate token error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // ==================== CONFIRMATION PAGES ROUTES (Authenticated) ====================

  // GET /api/confirmation-pages - List confirmation pages for tenant
  app.get("/api/confirmation-pages", requireAuth, requireTenant, async (req: Request, res: Response) => {
    try {
      const pages = await db
        .select()
        .from(meetingConfirmationPages)
        .where(eq(meetingConfirmationPages.tenantId, req.tenant!.id))
        .orderBy(desc(meetingConfirmationPages.createdAt));

      return res.json(pages);
    } catch (error) {
      console.error("[ConfirmationPages] List error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // POST /api/confirmation-pages - Create new confirmation page
  app.post("/api/confirmation-pages", requireAuth, requireTenant, async (req: Request, res: Response) => {
    try {
      const { name, title, subtitle, confirmationMessage, showDateTime, showLocation, showAddToCalendar, logo, logoAlign, iconColor, iconImage, iconType, ctaText, ctaUrl, customContent, designConfig } = req.body;

      if (!name || !title) {
        return res.status(400).json({ message: "Nome e título são obrigatórios" });
      }

      const [newPage] = await db
        .insert(meetingConfirmationPages)
        .values({
          tenantId: req.tenant!.id,
          name,
          title,
          subtitle,
          confirmationMessage: confirmationMessage || "Você receberá um e-mail com os detalhes.",
          showDateTime: showDateTime ?? true,
          showLocation: showLocation ?? true,
          showAddToCalendar: showAddToCalendar ?? true,
          logo,
          logoAlign: logoAlign || "center",
          iconColor: iconColor || "#22c55e",
          iconImage,
          iconType: iconType || "checkmark",
          ctaText,
          ctaUrl,
          customContent,
          designConfig,
        })
        .returning();

      return res.status(201).json(newPage);
    } catch (error) {
      console.error("[ConfirmationPages] Create error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // GET /api/confirmation-pages/:id - Get single confirmation page
  app.get("/api/confirmation-pages/:id", requireAuth, requireTenant, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;

      const [page] = await db
        .select()
        .from(meetingConfirmationPages)
        .where(and(
          eq(meetingConfirmationPages.id, id),
          eq(meetingConfirmationPages.tenantId, req.tenant!.id)
        ))
        .limit(1);

      if (!page) {
        return res.status(404).json({ message: "Página de confirmação não encontrada" });
      }

      return res.json(page);
    } catch (error) {
      console.error("[ConfirmationPages] Get error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // PATCH /api/confirmation-pages/:id - Update confirmation page
  app.patch("/api/confirmation-pages/:id", requireAuth, requireTenant, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { name, title, subtitle, confirmationMessage, showDateTime, showLocation, showAddToCalendar, logo, logoAlign, iconColor, iconImage, iconType, ctaText, ctaUrl, customContent, designConfig } = req.body;

      const [existing] = await db
        .select()
        .from(meetingConfirmationPages)
        .where(and(
          eq(meetingConfirmationPages.id, id),
          eq(meetingConfirmationPages.tenantId, req.tenant!.id)
        ))
        .limit(1);

      if (!existing) {
        return res.status(404).json({ message: "Página de confirmação não encontrada" });
      }

      const updateData: any = { updatedAt: new Date() };

      if (name !== undefined) updateData.name = name;
      if (title !== undefined) updateData.title = title;
      if (subtitle !== undefined) updateData.subtitle = subtitle;
      if (confirmationMessage !== undefined) updateData.confirmationMessage = confirmationMessage;
      if (showDateTime !== undefined) updateData.showDateTime = showDateTime;
      if (showLocation !== undefined) updateData.showLocation = showLocation;
      if (showAddToCalendar !== undefined) updateData.showAddToCalendar = showAddToCalendar;
      if (logo !== undefined) updateData.logo = logo;
      if (logoAlign !== undefined) updateData.logoAlign = logoAlign;
      if (iconColor !== undefined) updateData.iconColor = iconColor;
      if (iconImage !== undefined) updateData.iconImage = iconImage;
      if (iconType !== undefined) updateData.iconType = iconType;
      if (ctaText !== undefined) updateData.ctaText = ctaText;
      if (ctaUrl !== undefined) updateData.ctaUrl = ctaUrl;
      if (customContent !== undefined) updateData.customContent = customContent;
      if (designConfig !== undefined) updateData.designConfig = designConfig;

      const [updated] = await db
        .update(meetingConfirmationPages)
        .set(updateData)
        .where(eq(meetingConfirmationPages.id, id))
        .returning();

      return res.json(updated);
    } catch (error) {
      console.error("[ConfirmationPages] Update error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // DELETE /api/confirmation-pages/:id - Delete confirmation page
  app.delete("/api/confirmation-pages/:id", requireAuth, requireTenant, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;

      const [existing] = await db
        .select()
        .from(meetingConfirmationPages)
        .where(and(
          eq(meetingConfirmationPages.id, id),
          eq(meetingConfirmationPages.tenantId, req.tenant!.id)
        ))
        .limit(1);

      if (!existing) {
        return res.status(404).json({ message: "Página de confirmação não encontrada" });
      }

      await db.delete(meetingConfirmationPages).where(eq(meetingConfirmationPages.id, id));

      return res.json({ message: "Página de confirmação excluída com sucesso" });
    } catch (error) {
      console.error("[ConfirmationPages] Delete error:", error);
      return res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  return httpServer;
}
