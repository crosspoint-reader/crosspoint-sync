// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { useEffect, useState } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
vi.mock('./api.js',()=>({isApp:true}))
vi.mock('./catalogs.js',()=>({reader:async()=> 'http://reader',sendFile:vi.fn(async()=>{})}))
vi.mock('./device.js',async original=>({...await original(),connect:async()=>({status:{}}),folders:async()=>[],loadDevicePrefs:()=>({host:'reader',folder:'/'} )}))
vi.mock('./readers.js',async original=>{const real=await original();return {...real,refreshReaders:async()=>real.readers}})
vi.mock('./wallpaper/community.js',()=>({CATEGORIES:[],canFilter:true,communityPage:vi.fn(async({q,page})=>({items:Array.from({length:32},(_,i)=>({id:`${page}-${i}`,title:`${q||'Any'} ${page}-${i}`,thumb:''})),total:64})),fullImage:vi.fn(async w=>w.title)}))
vi.mock('./wallpaper/render.js',async original=>({...await original(),autoLevels:()=>({}),renderWallpaper:(image,settings)=>({name:image.src,rotation:settings.rotation}),toBmp:result=>new Blob([result?.name??'STALE'])}))
const store=vi.hoisted(()=>({entries:[{id:'old',name:'Old.png',size:1},{id:'new',name:'New.png',size:1}]}))
vi.mock('./importQueue.js',()=>({listImports:async()=>store.entries.map(e=>({...e})),readImport:async entry=>new File(['image'],entry.name),removeImport:async id=>{store.entries=store.entries.filter(e=>e.id!==id)}}))
import Wallpaper from './Wallpaper.jsx'
import {sendFile} from './catalogs.js'
import {communityPage,fullImage} from './wallpaper/community.js'
// Like the app: a new address shows its page from the top.
function Page(){
 const [hash,setHash]=useState(location.hash)
 useEffect(()=>{
  const on=()=>{setHash(location.hash);window.scrollTo(0,0)}
  addEventListener('hashchange',on)
  return ()=>removeEventListener('hashchange',on)
 },[])
 return <Wallpaper editing={hash.endsWith('/edit')}/>
}
afterEach(()=>{cleanup();location.hash='';vi.unstubAllGlobals();vi.restoreAllMocks()})
it('sends the selected queued image before its preview animation frame and removes only that image',async()=>{
 vi.stubGlobal('matchMedia',()=>({matches:false,addEventListener(){},removeEventListener(){}}))
 vi.stubGlobal('requestAnimationFrame',()=>1)
 vi.stubGlobal('cancelAnimationFrame',()=>{})
 vi.stubGlobal('Image',class {
  naturalWidth=100;naturalHeight=100
  set src(value){this.value=value;queueMicrotask(()=>this.onload?.())}
  get src(){return this.value}
 })
 vi.stubGlobal('URL',class extends URL { static createObjectURL(file){return file.name} static revokeObjectURL(){} })
 vi.spyOn(window,'scrollTo').mockImplementation(()=>{})
 render(<Page/>)
 fireEvent.click((await screen.findAllByRole('button',{name:'Edit sleep screen'}))[1])
 fireEvent.click(await screen.findByRole('button',{name:/Send to reader/}))
 await waitFor(()=>expect(store.entries.map(e=>e.id)).toEqual(['old']))
 const file=sendFile.mock.calls[0][0]
 const text=await new Promise(resolve=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.readAsText(file)})
 expect(text).toBe('New.png')
 expect(file.type).toBe('image/bmp')
})

it('goes back to the community list as it was left',async()=>{
 vi.stubGlobal('matchMedia',()=>({matches:false,addEventListener(){},removeEventListener(){}}))
 vi.stubGlobal('requestAnimationFrame',()=>1)
 vi.stubGlobal('cancelAnimationFrame',()=>{})
 vi.stubGlobal('Image',class { set src(value){queueMicrotask(()=>this.onload?.())} })
 vi.spyOn(window,'scrollTo').mockImplementation(async(x,y)=>{window.scrollY=y}) // newer Chromium returns a promise
 location.hash='#/send/wallpaper'
 render(<Page/>)
 fireEvent.change(await screen.findByRole('searchbox'),{target:{value:'cat'}})
 fireEvent.click(await screen.findByText('cat 1-3'))
 await screen.findByRole('button',{name:/Start over/})
 history.back()
 fireEvent.click(await screen.findByRole('button',{name:'Load more'}))
 const last=await screen.findByText('cat 2-30')
 const asked=communityPage.mock.calls.length
 window.scrollY=900
 let arrive
 fullImage.mockReturnValueOnce(new Promise(resolve=>{arrive=resolve}))
 fireEvent.click(last)
 await screen.findByText('Loading wallpaper…')
 expect(location.hash).toBe('#/send/wallpaper/edit')
 expect(screen.queryByRole('searchbox')).toBeNull()
 arrive('cat')
 await screen.findByRole('button',{name:/Start over/})
 expect(screen.queryByText('Loading wallpaper…')).toBeNull()
 expect(screen.queryByRole('searchbox')).toBeNull()
 expect(window.scrollY).toBe(0)
 history.back()
 await screen.findByRole('searchbox')
 expect(window.scrollY).toBe(900)
 expect(screen.getByRole('searchbox').value).toBe('cat')
 expect(screen.getByText('cat 2-30')).toBe(last)
 expect(communityPage).toHaveBeenCalledTimes(asked)
})

it('stays on the list when you go back before the wallpaper arrives',async()=>{
 vi.stubGlobal('matchMedia',()=>({matches:false,addEventListener(){},removeEventListener(){}}))
 vi.stubGlobal('Image',class { set src(value){queueMicrotask(()=>this.onload?.())} })
 vi.spyOn(window,'scrollTo').mockImplementation(async(x,y)=>{window.scrollY=y})
 let arrive
 fullImage.mockReturnValueOnce(new Promise(resolve=>{arrive=resolve}))
 location.hash='#/send/wallpaper'
 render(<Page/>)
 const item=await screen.findByText('Any 1-3')
 window.scrollY=900
 fireEvent.click(item)
 await screen.findByText('Loading wallpaper…')
 history.replaceState(null,'','#/send/wallpaper') // back, before the app has heard of it
 arrive('cat')
 await new Promise(resolve=>setTimeout(resolve,50))
 expect(location.hash).toBe('#/send/wallpaper')
 window.dispatchEvent(new Event('hashchange'))
 await screen.findByRole('searchbox')
 await new Promise(resolve=>setTimeout(resolve,50))
 expect(location.hash).toBe('#/send/wallpaper')
 expect(screen.getByRole('searchbox')).toBeTruthy()
 expect(screen.queryByText('Loading wallpaper…')).toBeNull()
 expect(window.scrollY).toBe(900)
})

it('moves the crop after a hold and leaves a swipe to the page',async()=>{
 vi.stubGlobal('matchMedia',()=>({matches:false,addEventListener(){},removeEventListener(){}}))
 vi.stubGlobal('requestAnimationFrame',()=>1)
 vi.stubGlobal('cancelAnimationFrame',()=>{})
 vi.stubGlobal('Image',class { naturalWidth=480;naturalHeight=1600;set src(value){queueMicrotask(()=>this.onload?.())} })
 vi.spyOn(window,'scrollTo').mockImplementation(()=>{})
 location.hash='#/send/wallpaper'
 const {container}=render(<Page/>)
 fireEvent.click(await screen.findByText('Any 1-3'))
 await screen.findByRole('button',{name:/Start over/})
 const canvas=container.querySelector('canvas')
 const finger=(type,clientY)=>{
  const event=new MouseEvent(type,{bubbles:true,clientX:50,clientY})
  Object.defineProperty(event,'pointerType',{value:'touch'})
  fireEvent(canvas,event)
 }
 const scrolls=()=>fireEvent.touchMove(canvas) // false once the page is held
 finger('pointerdown',100)
 finger('pointermove',130)
 await new Promise(resolve=>setTimeout(resolve,350))
 expect(scrolls()).toBe(true)
 finger('pointerup',130)
 finger('pointerdown',100)
 await waitFor(()=>expect(canvas.className).toContain('ring-brand-500'))
 expect(scrolls()).toBe(false)
 finger('pointerup',100)
 expect(scrolls()).toBe(true)
})

it('shows the list when the editor opens without an image',async()=>{
 vi.stubGlobal('matchMedia',()=>({matches:false,addEventListener(){},removeEventListener(){}}))
 vi.spyOn(window,'scrollTo').mockImplementation(()=>{})
 location.hash='#/send/wallpaper/edit'
 render(<Page/>)
 await waitFor(()=>expect(location.hash).toBe('#/send/wallpaper'))
 await screen.findByRole('searchbox')
})

it('starts over with the options an image opens with, on the same page',async()=>{
 vi.stubGlobal('matchMedia',()=>({matches:false,addEventListener(){},removeEventListener(){}}))
 vi.stubGlobal('requestAnimationFrame',()=>1)
 vi.stubGlobal('cancelAnimationFrame',()=>{})
 vi.stubGlobal('Image',class { set src(value){queueMicrotask(()=>this.onload?.())} })
 vi.spyOn(window,'scrollTo').mockImplementation(()=>{})
 location.hash='#/send/wallpaper'
 render(<Page/>)
 fireEvent.click(await screen.findByText('Any 1-3'))
 const startOver=await screen.findByRole('button',{name:/Start over/})
 const values=()=>['Device','Size','Dithering','Blacks','Contrast'].map(name=>screen.getByLabelText(new RegExp(`^${name}`)).value)
 const device=screen.getByLabelText('Device')
 fireEvent.change(device,{target:{value:device.options[1].value}})
 const before=values()
 fireEvent.change(screen.getByLabelText('Size'),{target:{value:'fit'}})
 fireEvent.change(screen.getByLabelText('Dithering'),{target:{value:'bayer'}})
 fireEvent.change(screen.getByLabelText(/^Contrast/),{target:{value:'40'}})
 fireEvent.click(screen.getByRole('switch',{name:'Invert'}))
 fireEvent.click(startOver)
 expect(values()).toEqual(before)
 expect(screen.getByRole('switch',{name:'Automatic'}).getAttribute('aria-checked')).toBe('true')
 expect(screen.getByRole('switch',{name:'Invert'}).getAttribute('aria-checked')).toBe('false')
 expect(location.hash).toBe('#/send/wallpaper/edit')
})
