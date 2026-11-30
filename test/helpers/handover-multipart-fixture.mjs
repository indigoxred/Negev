import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const digest='A'.repeat(32);
async function fixture({ detailedPage = false, densePage = false,
  userRelease = false, flaggedRelease = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'negev-plex-service-'));
  await mkdir(path.join(root, 'Anime'), { recursive: true });
  await writeFile(path.join(root, 'Anime', 'one.mkv'), 'video');
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(`${url.hostname}${url.pathname}`);
    if (url.hostname === 'plex' && url.pathname === '/library/sections') {
      return Response.json({ MediaContainer: { size: 1, Directory: [{
        key: '102', type: 'show', agent: 'tv.plex.agents.custom.shoko',
        scanner: 'Plex TV Series',
        Location: [{ path: '/anime-native/Relay' }],
      }] } });
    }
    if (url.hostname === 'plex' && url.pathname === '/library/sections/102') {
      return Response.json({ MediaContainer: { librarySectionID: 102,
        Directory: [{ type: '4', key: '/library/sections/102/all?type=4' }] } });
    }
    if (url.hostname === 'plex' && url.pathname === '/library/sections/102/all') {
      if (url.searchParams.has('guid')) {
        return Response.json({ MediaContainer: { librarySectionID: 102,
          offset: 0, totalSize: 1, size: 1,
          Metadata: [{ ratingKey: '500', type: 'episode',
            librarySectionID: 102, guid: url.searchParams.get('guid') }] } });
      }
      if (densePage) {
        const metadata = Array.from({ length: 5 }, (_, card) => ({
          ratingKey: String(500 + card), type: 'episode', librarySectionID: 102,
          guid: `tv.plex.agents.custom.shoko://episode/e${555 + card}`,
          grandparentGuid: 'tv.plex.agents.custom.shoko://show/99',
          Media: [{ Part: Array.from({ length: 20 }, (_, part) => ({
            id: 900 + card * 20 + part, size: 5,
            file: '/source-pure/Anime/one.mkv',
          })) }],
        }));
        return Response.json({ MediaContainer: { librarySectionID: 102,
          offset: 0, totalSize: 5, size: 5, Metadata: metadata } });
      }
      return Response.json({ MediaContainer: { librarySectionID: 102, offset: 0,
        totalSize: 1, size: 1, Metadata: [{ ratingKey: '500', type: 'episode',
          librarySectionID: 102,
          ...(detailedPage ? { guid: 'tv.plex.agents.custom.shoko://episode/e555',
            grandparentGuid: 'tv.plex.agents.custom.shoko://show/99',
            Media: [{ Part: [{ id: 900, size: 5,
              file: '/source-pure/Anime/one.mkv' }] }] } : {}) }] } });
    }
    if (url.hostname === 'plex' && url.pathname === '/library/metadata/500') {
      return Response.json({ MediaContainer: { size: 1, Metadata: [{
        ratingKey: '500', type: 'episode', librarySectionID: 102,
        guid: 'tv.plex.agents.custom.shoko://episode/e555',
        grandparentGuid: 'tv.plex.agents.custom.shoko://show/99',
        Media: [{ Part: [{ id: 900, size: 5,
          file: '/source-pure/Anime/one.mkv' }] }],
      }] } });
    }
    if (url.hostname === 'shoko' && url.pathname ===
        '/api/v3/Episode/AniDB/1001/Episode') {
      return Response.json({ IDs: { ID: 555, ParentSeries: 99,
        AniDB: 1001 }, Files: [{ ID: 51,
        Size: 5, IsIgnored: false, Hashes: [{ Type: 'ED2K', Value: digest }],
        Release: userRelease ? { ID: null, ProviderName: 'User',
          IsCorrupted: false,
          CrossReferences: [{ AnidbAnimeID: 42, AnidbEpisodeID: 1001,
            PercentageStart: 0, PercentageEnd: 100 }] } :
        { ID: `anidb://${digest}+5`, ProviderName: 'AniDB',
          ReleaseURI: 'https://anidb.net/file/800', FileSize: 5,
          IsCorrupted: flaggedRelease,
          Hashes: [{ Type: 'ED2K', Value: digest }],
          CrossReferences: [{ AnidbAnimeID: 42, AnidbEpisodeID: 1001,
            PercentageStart: null, PercentageEnd: null }] },
        Locations: [{ FileID: 51, IsAccessible: true,
          AbsolutePath: '/pure/Anime/one.mkv' }],
      }] });
    }
    return new Response(null, { status: 404 });
  };
  const config = { dbPath: path.join(root, 'negev.sqlite'),
    shokoBaseUrl: 'http://shoko:8111/', shokoApiKey: 'synthetic',
    plexBaseUrl: 'http://plex:32400/', plexToken: 'synthetic',
    publicSections: { episode: [102], movie: [] },
    shokoMount: { appRoot: '/pure', localRoot: root },
    plexMount: { appRoot: '/source-pure', localRoot: root },
    fetchImpl, now: () => 100 };
  return { config, calls };
}


async function multipartServiceFixture(){const x=await fixture();const root=x.config.shokoMount.localRoot;await writeFile(path.join(root,'Anime','two.mkv'),'videos');const original=x.config.fetchImpl;const files=[0,1].map(i=>{const size=5+i,digest=(i?'B':'A').repeat(32);return{ID:51+i,Size:size,IsIgnored:false,Updated:'2026-11-23T00:00:00Z',Hashes:[{Type:'ED2K',Value:digest}],Locations:[{FileID:51+i,IsAccessible:true,AbsolutePath:'/pure/Anime/'+(i?'two':'one')+'.mkv'}],SeriesIDs:[{SeriesID:{ID:99,AniDB:42},EpisodeIDs:[{ID:555,AniDB:1001}]}],Release:{ID:'anidb://'+digest+'+'+size,ProviderName:'AniDB',ReleaseURI:'https://anidb.net/file/'+(800+i),FileSize:size,IsCorrupted:false,Hashes:[{Type:'ED2K',Value:digest}],CrossReferences:[{AnidbAnimeID:42,AnidbEpisodeID:1001,PercentageStart:i*50,PercentageEnd:(i+1)*50}]}}});const card={ratingKey:'500',type:'episode',librarySectionID:102,guid:'tv.plex.agents.custom.shoko://episode/e555',grandparentGuid:'tv.plex.agents.custom.shoko://show/99',Media:[{id:700,Part:files.map((f,i)=>({id:900+i,size:f.Size,file:'/source-pure/Anime/'+(i?'two':'one')+'.mkv'}))}]};x.config.fetchImpl=async url=>{if(url.hostname==='shoko'){if(url.pathname==='/api/v3/Series/AniDB/Search')return Response.json({Total:1,List:[{ID:42,Title:'Example'}]});if(url.pathname==='/api/v3/Series/AniDB/42')return Response.json({ID:42,Title:'Example',Type:'TV',AirDate:'2020-01-01',EndDate:'2020-02-01',EpisodeCount:1,Restricted:false});if(url.pathname==='/api/v3/Series/AniDB/42/Episode')return Response.json({Total:1,List:[{ID:1001,AnimeID:42,EpisodeNumber:1,Type:'Episode',Title:'One',AirDate:'2020-01-01'}]});if(url.pathname==='/api/v3/Episode/AniDB/1001/Episode')return Response.json({IDs:{ID:555,ParentSeries:99,AniDB:1001},Files:files});if(url.pathname==='/api/v3/File/51'||url.pathname==='/api/v3/File/52')return Response.json(files[Number(url.pathname.split('/').at(-1))-51]);}if(url.hostname==='plex'&&url.pathname==='/library/metadata/500')return Response.json({MediaContainer:{size:1,Metadata:[card]}});return original(url)};return{...x,root,files,card};}
export {multipartServiceFixture};
