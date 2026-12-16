/* =====================================================================
   Supabase settings  (the ONLY file you need to edit)
   ---------------------------------------------------------------------
   supabaseUrl : Supabase -> Project Settings -> Data API -> Project URL
   supabaseKey : Supabase -> Project Settings -> API Keys
                 copy the  "Publishable key"  (starts with sb_publishable_...)
                 (or the older "anon public" key - both work)

   This key is MEANT to be public, it is safe to put on GitHub.
   NEVER paste the "secret" or "service_role" key here.
   ===================================================================== */
window.MESS_CONFIG = {
  supabaseUrl: 'https://ybghshqxohvmpkacungw.supabase.co',
  supabaseKey: 'sb_publishable_4Vww_FDfKyg7p5AuHAXioA_uVP-KYyM',
   pollSeconds: 4,

  emailjs: {
    publicKey:  'তোমার_public_key',
    serviceId:  'service_xxxxxxx',
    templateId: 'template_xxxxxxx'
  }        // how often each phone checks for updates
};
