import {timingSafeEqual} from 'node:crypto';
import type {MediaAdmission} from './media-admission.js';

/** Process-local admission barrier. HTTP scans and catalog publication share
 * this instance. Every other process still requires its own startup hold or an
 * external launcher/credential fence; this is never proof of a fleet drain. */
export class ScanMaintenanceError extends Error {
 readonly statusCode=503;
 constructor(){super('Library scans are paused for maintenance. Try again later.');}
}
export class ScanMaintenanceOwnerError extends Error {
 readonly statusCode=409;
 constructor(){super('Scan maintenance is controlled by another session.');}
}
const validToken=(token:unknown):token is string=>typeof token==='string'&&/^[a-f0-9]{64}$/.test(token);
/** A startup-paused instance is intentionally held until its coordinator
 * supplies the same token; remove this configuration for future restarts. */
export function scanMaintenanceTokenFromEnvironment(environment:NodeJS.ProcessEnv):string|undefined{
 const setting=environment.MEDIA_SCAN_START_PAUSED,token=environment.MEDIA_SCAN_MAINTENANCE_TOKEN;
 if(setting!==undefined&&setting!=='true'&&setting!=='false')throw new Error('Invalid scan maintenance startup state');
 if(setting==='true'){if(!validToken(token))throw new Error('Invalid scan maintenance token');return token;}
 if(token!==undefined)throw new Error('Unexpected scan maintenance token');
 return undefined;
}
export class ScanAdmissionGate {
 private paused=false;
 private admitting=0;
 private owner:Buffer|null=null;
 constructor(startupToken?:string){if(startupToken!==undefined){if(!validToken(startupToken))throw new Error('Invalid scan maintenance token');this.owner=Buffer.from(startupToken,'hex');this.paused=true;}}
 private owns(token:unknown):boolean{return validToken(token)&&this.owner!==null&&timingSafeEqual(this.owner,Buffer.from(token,'hex'));}
 pause(token:string):void{
  if(!validToken(token))throw new ScanMaintenanceOwnerError();
  if(this.paused){if(!this.owns(token))throw new ScanMaintenanceOwnerError();return;}
  this.owner=Buffer.from(token,'hex');this.paused=true;
 }
 open(token:string):void{
  if(!this.paused||!this.owns(token))throw new ScanMaintenanceOwnerError();
  this.paused=false;this.owner?.fill(0);this.owner=null;
 }
 status():{paused:boolean;admitting:number}{return {paused:this.paused,admitting:this.admitting};}
 /** Check before queueing and again after the existing physical/database
  * admission grants entry. A writer queued before pause cannot publish later. */
 fence(admission:MediaAdmission):MediaAdmission{
  return {run:async(operation,options)=>this.admit(()=>admission.run(
   client=>this.admit(()=>operation(client)),options))};
 }
 admit<T>(operation:()=>T):T {
  if(this.paused)throw new ScanMaintenanceError();
  this.admitting++;
  try{
   const value=operation();
   if(value && typeof (value as {then?:unknown}).then==='function'){
    return Promise.resolve(value).finally(()=>{this.admitting--;}) as T;
   }
   this.admitting--;return value;
  }catch(error){this.admitting--;throw error;}
 }
}
