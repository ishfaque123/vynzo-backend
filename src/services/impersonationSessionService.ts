import { prisma } from '../config/prisma';
import { logAdminActionStrict } from './adminAuditLogService';

export async function createImpersonationSession(input:{adminId:string;adminUsername?:string;targetUserId:string;targetUsername?:string;expiresAt:Date;ipAddress?:string}) {
  return prisma.$transaction(async (tx:any)=>{
    const session=await tx.adminImpersonationSession.create({data:{adminId:input.adminId,targetUserId:input.targetUserId,expiresAt:input.expiresAt}});
    await logAdminActionStrict({adminId:input.adminId,adminUsername:input.adminUsername,action:'user_impersonate_start',targetUserId:input.targetUserId,targetUsername:input.targetUsername,details:`View session ${session.id} started; read-only until ${input.expiresAt.toISOString()}.`,ipAddress:input.ipAddress},tx);
    return session;
  });
}

export async function validateImpersonationSession(sessionId:string|undefined,adminId:string|undefined,targetUserId:string,adminAccountSessionId?:string) {
  if(!sessionId||!adminId||!adminAccountSessionId) return null;
  const session=await prisma.adminImpersonationSession.findUnique({where:{id:sessionId}});
  if(!session||session.revokedAt||session.expiresAt<=new Date()||session.adminId!==adminId||session.targetUserId!==targetUserId) return null;
  const [admin,target]=await Promise.all([
    prisma.user.findUnique({where:{id:adminId},select:{id:true,username:true,displayName:true,role:true,accountStatus:true}}),
    prisma.user.findUnique({where:{id:targetUserId},select:{id:true,username:true,displayName:true,role:true,accountStatus:true}}),
  ]);
  if(!admin||admin.accountStatus!=='active'||admin.role!=='superadmin') return null;
  // Tied to the admin's own login session: remote logout / device revoke
  // of that session ends the view immediately, not at token expiry.
  const adminLogin=await prisma.accountSession.findUnique({where:{id:adminAccountSessionId},select:{id:true,userId:true}});
  if(!adminLogin||adminLogin.userId!==adminId) return null;
  if(!target||target.accountStatus!=='active'||target.role==='admin'||target.role==='superadmin') return null;
  return {session,admin,target};
}

export async function revokeImpersonationSession(input:{sessionId?:string;adminId:string;adminUsername?:string;targetUserId?:string;ipAddress?:string;action?:string}) {
  if(!input.sessionId) return false;
  const session=await prisma.adminImpersonationSession.findUnique({where:{id:input.sessionId}});
  if(!session||session.adminId!==input.adminId) return false;
  // Revocation lands first and is never rolled back by an audit failure:
  // an expired/exiting session must stay dead even if audit storage is down.
  if(!session.revokedAt) await prisma.adminImpersonationSession.update({where:{id:session.id},data:{revokedAt:new Date()}});
  try {
    await logAdminActionStrict({adminId:input.adminId,adminUsername:input.adminUsername,action:input.action||'user_impersonate_stop',targetUserId:input.targetUserId||session.targetUserId,details:`View session ${session.id} revoked.`,ipAddress:input.ipAddress});
  } catch (error) { console.error('Failed to audit impersonation revocation', error); }
  return true;
}

export async function revokeAdminImpersonations(adminId:string,ipAddress?:string) {
  const sessions=await prisma.adminImpersonationSession.findMany({where:{adminId,revokedAt:null}});
  // One failure must never leave the rest live.
  const results=await Promise.allSettled(sessions.map((s:any)=>revokeImpersonationSession({sessionId:s.id,adminId,targetUserId:s.targetUserId,ipAddress,action:'user_impersonate_logout_revoke'})));
  results.forEach((r:any)=>{ if(r.status==='rejected') console.error('Failed to revoke a view session on logout', r.reason); });
}
